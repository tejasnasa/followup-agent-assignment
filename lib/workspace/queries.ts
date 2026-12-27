import { asc, eq, isNotNull } from "drizzle-orm";

import type { Database } from "../../db";
import {
  emailMessages,
  invoices,
  promiseSchedule,
  replyAnalysis,
  replyMatches,
  type Invoice,
  type ReplyAnalysis,
} from "../../db/schema";
import type {
  AttentionReason,
  InvoiceStatus,
  ReplyClassification,
} from "../domain";

export interface WorkspaceReplySnapshot {
  replyId: number;
  receivedAt: string;
  fromAddr: string;
  subject: string;
  /** Original customer reply text (never rewritten by the classifier). */
  body: string;
  classification: ReplyClassification | null;
  confidence: number | null;
  targetInvoices: string[];
  promisedDateRaw: string | null;
  promisedDate: string | null;
  promisedDateApproximate: boolean;
  promisedDatePast: boolean;
  promisedAmountInr: number | null;
  paidClaimAmountInr: number | null;
  /** Agent's one-line summary in the customer's terms. */
  reasonText: string | null;
  secondarySignals: string[];
  quotedEvidence: string | null;
  needsReview: boolean;
  fallback: string;
}

export interface AttentionPromiseSnapshot {
  scheduleId: number;
  promisedDate: string | null;
  promisedAmountInr: number | null;
  alertAt: string;
  state: string;
}

export interface AttentionItem {
  invoiceId: number;
  invoiceNo: string;
  customerName: string;
  contactName: string;
  contactEmail: string;
  amountInr: number;
  invoiceDate: string;
  dueDate: string;
  status: InvoiceStatus;
  attentionReason: AttentionReason;
  attachedAt: string;
  closedNote: string | null;
  chaseStartedAt: string | null;
  /** Active/alerted promise schedule (if the item came from a promise). */
  promise: AttentionPromiseSnapshot | null;
  /** Most recent matched reply, including after handover (latest reply wins). */
  latestReply: WorkspaceReplySnapshot | null;
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

function replySnapshotFrom(
  message: typeof emailMessages.$inferSelect,
  analysis: ReplyAnalysis | undefined,
): WorkspaceReplySnapshot {
  const meta = analysis ? recordOf(recordOf(analysis.modelRawJson)._meta) : {};
  const resolved = recordOf(meta.resolvedDate);
  return {
    replyId: message.id,
    receivedAt: (message.receivedAt ?? new Date(0)).toISOString(),
    fromAddr: message.fromAddr,
    subject: message.subject,
    body: message.body,
    classification: analysis?.classification ?? null,
    confidence: analysis?.confidence ?? null,
    targetInvoices: analysis?.matchedInvoicesJson ?? [],
    promisedDateRaw: analysis?.promisedDateRaw ?? null,
    promisedDate: analysis?.promisedDate ?? null,
    promisedDateApproximate: analysis?.promisedDateApproximate ?? false,
    promisedDatePast:
      typeof resolved.isPast === "boolean" ? resolved.isPast : false,
    promisedAmountInr: analysis?.promisedAmountInr ?? null,
    paidClaimAmountInr: analysis?.paidClaimedAmountInr ?? null,
    reasonText: analysis?.reasonText ?? null,
    secondarySignals: analysis?.secondarySignalsJson ?? [],
    quotedEvidence: analysis?.quotedEvidence ?? null,
    needsReview: analysis?.needsReview ?? false,
    fallback: typeof meta.fallback === "string" ? meta.fallback : "none",
  };
}

/**
 * Latest matched inbound reply for each invoice. Uses decisive `matched`
 * links, legacy `email_messages.invoice_id`, and confident classifier targets.
 * Replies after handover are included, so the workspace always shows the
 * latest customer intent (e.g. #4 paid after #3 dispute).
 */
export async function getLatestRepliesByInvoice(
  db: Database,
): Promise<Map<number, WorkspaceReplySnapshot>> {
  const [allInvoices, inboundRows, matchRows, analysisRows] = await Promise.all([
    db
      .select({ id: invoices.id, invoiceNo: invoices.invoiceNo })
      .from(invoices),
    db
      .select()
      .from(emailMessages)
      .where(eq(emailMessages.direction, "in"))
      .orderBy(asc(emailMessages.receivedAt), asc(emailMessages.id)),
    db
      .select({
        replyId: replyMatches.replyId,
        invoiceId: replyMatches.invoiceId,
        role: replyMatches.role,
      })
      .from(replyMatches),
    db.select().from(replyAnalysis),
  ]);

  const invoiceIdByNo = new Map(
    allInvoices.map((invoice) => [invoice.invoiceNo.toUpperCase(), invoice.id]),
  );
  const invoiceIdsByReply = new Map<number, Set<number>>();
  for (const match of matchRows) {
    if (match.role !== "matched") continue;
    const set = invoiceIdsByReply.get(match.replyId) ?? new Set<number>();
    set.add(match.invoiceId);
    invoiceIdsByReply.set(match.replyId, set);
  }
  const analysisByReply = new Map(analysisRows.map((row) => [row.replyId, row]));

  for (const message of inboundRows) {
    const set = invoiceIdsByReply.get(message.id) ?? new Set<number>();
    if (
      message.matchStatus === "matched" &&
      message.invoiceId !== null &&
      set.size === 0
    ) {
      set.add(message.invoiceId);
    }
    const analysis = analysisByReply.get(message.id);
    if (
      analysis &&
      !analysis.needsReview &&
      analysis.classification !== "other"
    ) {
      for (const invoiceNo of analysis.matchedInvoicesJson ?? []) {
        const invoiceId = invoiceIdByNo.get(invoiceNo.toUpperCase());
        if (invoiceId !== undefined) set.add(invoiceId);
      }
    }
    if (set.size > 0) invoiceIdsByReply.set(message.id, set);
  }

  const latest = new Map<number, WorkspaceReplySnapshot>();
  // inboundRows are oldest -> newest, so later snapshots overwrite earlier.
  for (const message of inboundRows) {
    const invoiceIds = invoiceIdsByReply.get(message.id);
    if (!invoiceIds || invoiceIds.size === 0) continue;
    const snapshot = replySnapshotFrom(message, analysisByReply.get(message.id));
    for (const invoiceId of invoiceIds) {
      latest.set(invoiceId, snapshot);
    }
  }
  return latest;
}

function invoiceAsAttentionItem(
  invoice: Invoice,
  latestReply: WorkspaceReplySnapshot | null,
  promise: AttentionPromiseSnapshot | null,
): AttentionItem {
  return {
    invoiceId: invoice.id,
    invoiceNo: invoice.invoiceNo,
    customerName: invoice.customerName,
    contactName: invoice.contactName,
    contactEmail: invoice.contactEmail,
    amountInr: invoice.amountInr,
    invoiceDate: invoice.invoiceDate,
    dueDate: invoice.dueDate,
    status: invoice.status,
    attentionReason: invoice.attentionReason as AttentionReason,
    attachedAt: (invoice.attachedAt ?? new Date(0)).toISOString(),
    closedNote: invoice.closedNote,
    chaseStartedAt: invoice.chaseStartedAt?.toISOString() ?? null,
    promise,
    latestReply,
  };
}

/** Needs-attention queue ordered by oldest handover first. */
export async function listAttentionItems(db: Database): Promise<AttentionItem[]> {
  const [invoiceRows, promiseRows, latestReplies] = await Promise.all([
    db
      .select()
      .from(invoices)
      .where(isNotNull(invoices.attentionReason))
      .orderBy(asc(invoices.attachedAt), asc(invoices.id)),
    db
      .select()
      .from(promiseSchedule)
      .orderBy(asc(promiseSchedule.id)),
    getLatestRepliesByInvoice(db),
  ]);

  const latestPromiseByInvoice = new Map<number, AttentionPromiseSnapshot>();
  for (const schedule of promiseRows) {
    if (schedule.state === "met") continue;
    latestPromiseByInvoice.set(schedule.invoiceId, {
      scheduleId: schedule.id,
      promisedDate: schedule.promisedDate,
      promisedAmountInr: schedule.promisedAmountInr,
      alertAt: schedule.alertAt.toISOString(),
      state: schedule.state,
    });
  }

  return invoiceRows.map((invoice) =>
    invoiceAsAttentionItem(
      invoice,
      latestReplies.get(invoice.id) ?? null,
      latestPromiseByInvoice.get(invoice.id) ?? null,
    ),
  );
}

/** Latest reply for one invoice (single-invoice convenience helper). */
export async function getLatestReplyForInvoice(
  db: Database,
  invoiceId: number,
): Promise<WorkspaceReplySnapshot | null> {
  const latest = await getLatestRepliesByInvoice(db);
  return latest.get(invoiceId) ?? null;
}
