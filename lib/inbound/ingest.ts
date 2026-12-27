import { createHash } from "node:crypto";

import { and, eq, isNotNull } from "drizzle-orm";

import type { Database, DbTransaction } from "../../db";
import {
  activityLog,
  emailMessages,
  invoices,
  replyMatches,
  runs,
  type NewActivityLogEntry,
  type NewReplyMatch,
} from "../../db/schema";
import { virtualNow as computeVirtualNow } from "../clock";
import {
  INBOUND_SOURCES,
  type InboundSource,
  type MatchBasis,
  type ReplyMatchStatus,
} from "../domain";
import { SchedulerError } from "../errors";
import {
  extractMessageIds,
  normalizeEmailAddress,
  normalizeMessageId,
} from "../message-id";
import { matchInboundEmail, type MatchResult } from "./match";
import type { InboundMessageInput } from "./types";

export interface IngestInboundOptions {
  realNow?: Date;
  /** Explicit business timestamp (overrides the virtual clock; used by tests/fixtures). */
  receivedAt?: Date | string | null;
}

export interface IngestInboundResult {
  status: "ingested" | "duplicate";
  replyId: number | null;
  matchStatus: ReplyMatchStatus | null;
  matchBasis: MatchBasis | null;
  matchReason: string | null;
  matchedInvoices: { id: number; invoiceNo: string }[];
  candidateInvoices: { id: number; invoiceNo: string }[];
  mentionedInvoiceNos: string[];
  senderKnown: boolean;
  activityId: number | null;
  /** Business time attached to the stored reply/activity. */
  receivedAt: string | null;
}

function parseReceivedAt(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new SchedulerError("INVALID_REPLY", "receivedAt must be a valid date", 400);
  }
  return date;
}

function resolveSource(input: InboundMessageInput): InboundSource {
  const source = input.source ?? "sim";
  if (!(INBOUND_SOURCES as readonly string[]).includes(source)) {
    throw new SchedulerError(
      "INVALID_REPLY",
      `source must be one of: ${INBOUND_SOURCES.join(", ")}`,
      400,
    );
  }
  return source;
}

function resolveUid(input: InboundMessageInput): number | null {
  if (input.uid === null || input.uid === undefined) return null;
  if (!Number.isInteger(input.uid) || input.uid <= 0) {
    throw new SchedulerError("INVALID_REPLY", "uid must be a positive integer", 400);
  }
  return input.uid;
}

function deriveMessageId(
  input: InboundMessageInput,
  source: InboundSource,
  uid: number | null,
  rawMessage: string,
): string {
  const provided = input.messageId?.trim();
  if (provided) return normalizeMessageId(provided);
  if (uid !== null) return `<${source}-uid-${uid}@followup.local>`;
  const digest = createHash("sha256")
    .update(rawMessage)
    .update("\0")
    .update(input.from)
    .update("\0")
    .update(input.to ?? "")
    .digest("hex")
    .slice(0, 32);
  return `<${source}-${digest}@followup.local>`;
}

function buildRawFallback(
  input: InboundMessageInput,
  messageId: string,
  inReplyTo: string | null,
  references: string | null,
  toAddr: string,
): string {
  const headers = [
    `Message-ID: ${messageId}`,
    `From: ${input.from}`,
    `To: ${toAddr}`,
    `Subject: ${input.subject ?? ""}`,
  ];
  if (inReplyTo) headers.push(`In-Reply-To: ${inReplyTo}`);
  if (references) headers.push(`References: ${references}`);
  return `${headers.join("\r\n")}\r\n\r\n${input.body}`;
}

async function findExistingReply(
  tx: DbTransaction,
  messageId: string,
  source: InboundSource,
  uid: number | null,
) {
  const [byMessageId] = await tx
    .select()
    .from(emailMessages)
    .where(and(eq(emailMessages.direction, "in"), eq(emailMessages.messageId, messageId)))
    .limit(1);
  if (byMessageId) return byMessageId;
  if (uid !== null) {
    const [byUid] = await tx
      .select()
      .from(emailMessages)
      .where(
        and(
          eq(emailMessages.direction, "in"),
          eq(emailMessages.source, source),
          eq(emailMessages.uid, uid),
        ),
      )
      .limit(1);
    if (byUid) return byUid;
  }
  return undefined;
}

function duplicateResult(
  existing: typeof emailMessages.$inferSelect | undefined,
): IngestInboundResult {
  return {
    status: "duplicate",
    replyId: existing?.id ?? null,
    matchStatus: existing?.matchStatus ?? null,
    matchBasis: existing?.matchBasis ?? null,
    matchReason: existing?.matchReason ?? null,
    matchedInvoices: [],
    candidateInvoices: [],
    mentionedInvoiceNos: [],
    senderKnown: false,
    activityId: null,
    receivedAt: null,
  };
}

function buildSummary(match: MatchResult, fromEmail: string): string {
  const sender = fromEmail || "unknown sender";
  if (match.status === "matched") {
    const invoiceNos = match.matches.map((m) => m.invoiceNo).join(", ");
    return match.senderKnown
      ? `Reply received from ${sender} matching ${invoiceNos}`
      : `Reply received from unknown/new address ${sender} matching ${invoiceNos} (contact on file unchanged)`;
  }
  if (match.status === "needs_classifier") {
    const candidates = match.candidates.map((m) => m.invoiceNo).join(", ");
    return `Reply received from ${sender} — classifier needed (candidate invoices ${candidates})`;
  }
  return `Unmatched reply received from ${sender}`;
}

/**
 * Shared inbound pipeline:
 *  - dedupe by Message-ID (or source+UID for UID-only mail) and store raw+UID
 *  - match using the Phase 4 priority order
 *  - one inbound `email_messages` row linked to one or many invoices via
 *    `reply_matches` (decisive `matched` links, or `candidate` links awaiting
 *    the Phase 5 classifier)
 *  - log a `reply_received` activity entry; unmatched replies are explicitly
 *    logged and left with `match_status = 'unmatched'` for the workspace
 *
 * It never edits `invoices.contact_email` (new/unknown senders cannot silently
 * change the customer's address on file).
 */
export async function ingestInboundMessage(
  db: Database,
  input: InboundMessageInput,
  options: IngestInboundOptions = {},
): Promise<IngestInboundResult> {
  const realNow = options.realNow ?? new Date();
  const source = resolveSource(input);
  const uid = resolveUid(input);
  const fromAddr = input.from?.trim() || "unknown";
  const fromEmail = normalizeEmailAddress(fromAddr);
  const subject = input.subject?.trim() ?? "";
  const body = input.body ?? "";
  const explicitReceivedAt = parseReceivedAt(options.receivedAt ?? input.receivedAt ?? null);
  const inReplyToIds = extractMessageIds(input.inReplyTo ?? null);
  const referenceIds = extractMessageIds(input.references ?? null);
  const inReplyTo = inReplyToIds.length > 0 ? inReplyToIds.join(" ") : null;
  const references = referenceIds.length > 0 ? referenceIds.join(" ") : null;

  return db.transaction(async (tx) => {
    const toAddr =
      input.to?.trim() ||
      process.env.TEST_INBOX?.trim() ||
      process.env.IMAP_USER?.trim() ||
      "inbox@followup.local";
    const seedText =
      input.rawMessage && input.rawMessage.length > 0
        ? input.rawMessage
        : [fromAddr, toAddr, subject, body, inReplyTo ?? "", references ?? ""].join("\0");
    const messageId = deriveMessageId(input, source, uid, seedText);
    const rawMessage =
      input.rawMessage && input.rawMessage.length > 0
        ? input.rawMessage
        : buildRawFallback(input, messageId, inReplyTo, references, toAddr);

    const existing = await findExistingReply(tx, messageId, source, uid);
    if (existing) return duplicateResult(existing);

    const [activeRun] = await tx
      .select()
      .from(runs)
      .where(eq(runs.status, "active"))
      .limit(1);
    const receivedAt =
      explicitReceivedAt ?? (activeRun ? computeVirtualNow(activeRun, realNow) : realNow);

    const invoiceRows = await tx
      .select({
        id: invoices.id,
        invoiceNo: invoices.invoiceNo,
        customerName: invoices.customerName,
        contactEmail: invoices.contactEmail,
        status: invoices.status,
      })
      .from(invoices);
    const outboundRows = await tx
      .select({
        messageId: emailMessages.messageId,
        invoiceId: emailMessages.invoiceId,
      })
      .from(emailMessages)
      .where(
        and(
          eq(emailMessages.direction, "out"),
          isNotNull(emailMessages.messageId),
          isNotNull(emailMessages.invoiceId),
        ),
      );
    const outboundMessages = outboundRows.flatMap((row) =>
      row.messageId && row.invoiceId !== null
        ? [{ messageId: row.messageId, invoiceId: row.invoiceId }]
        : [],
    );

    const match = matchInboundEmail(
      {
        from: fromAddr,
        subject,
        body,
        inReplyTo,
        references,
      },
      { invoices: invoiceRows, outboundMessages },
    );

    const primaryInvoiceId =
      match.status === "matched" && match.matches.length > 0 ? match.matches[0].invoiceId : null;

    const insertedRows = await tx
      .insert(emailMessages)
      .values({
        invoiceId: primaryInvoiceId,
        direction: "in",
        stepNo: null,
        messageId,
        inReplyTo,
        references,
        fromAddr,
        toAddr,
        subject,
        body,
        sentAt: null,
        receivedAt,
        uid,
        source,
        rawMessage,
        matchStatus: match.status,
        matchBasis: match.basis,
        matchReason: match.reason,
      })
      .onConflictDoNothing()
      .returning({ id: emailMessages.id });

    const inserted = insertedRows[0];
    if (!inserted) {
      // Lost a race with an identical reply; treat as idempotent duplicate.
      const raced = await findExistingReply(tx, messageId, source, uid);
      return duplicateResult(raced);
    }
    const replyId = inserted.id;

    const matchRows: NewReplyMatch[] = [];
    if (match.status === "matched") {
      for (const item of match.matches) {
        matchRows.push({
          replyId,
          invoiceId: item.invoiceId,
          role: "matched",
          basis: item.basis,
        });
      }
    } else if (match.status === "needs_classifier") {
      for (const item of match.candidates) {
        matchRows.push({
          replyId,
          invoiceId: item.invoiceId,
          role: "candidate",
          basis: item.basis,
        });
      }
    }
    if (matchRows.length > 0) {
      await tx.insert(replyMatches).values(matchRows);
    }

    const matchedInvoices =
      match.status === "matched"
        ? match.matches.map((m) => ({ id: m.invoiceId, invoiceNo: m.invoiceNo }))
        : [];
    const candidateInvoices =
      match.status === "needs_classifier"
        ? match.candidates.map((m) => ({ id: m.invoiceId, invoiceNo: m.invoiceNo }))
        : [];
    const summary = buildSummary(match, fromEmail);
    const reason = match.reason;
    const metadata = {
      replyId,
      messageId,
      inReplyTo,
      references,
      fromAddr,
      fromEmail,
      toAddr,
      subject,
      source,
      uid,
      matchStatus: match.status,
      matchBasis: match.basis,
      matchedInvoices,
      candidateInvoices,
      mentionedInvoiceNos: match.mentionedInvoiceNos,
      senderKnown: match.senderKnown,
    } satisfies Record<string, unknown>;

    const activityValues: NewActivityLogEntry = {
      virtualTs: receivedAt,
      realTs: realNow,
      invoiceId: primaryInvoiceId,
      actor: "agent",
      eventType: "reply_received",
      summary,
      reason,
      metadataJson: metadata,
    };
    const activityRows = await tx
      .insert(activityLog)
      .values(activityValues)
      .returning({ id: activityLog.id });

    return {
      status: "ingested",
      replyId,
      matchStatus: match.status,
      matchBasis: match.basis,
      matchReason: reason,
      matchedInvoices,
      candidateInvoices,
      mentionedInvoiceNos: match.mentionedInvoiceNos,
      senderKnown: match.senderKnown,
      activityId: activityRows[0]?.id ?? null,
      receivedAt: receivedAt.toISOString(),
    } satisfies IngestInboundResult;
  });
}
