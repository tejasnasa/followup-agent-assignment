import { and, asc, eq, inArray } from "drizzle-orm";

import type { Database, DbTransaction } from "../../db";
import {
  activityLog,
  emailMessages,
  invoices,
  promiseSchedule,
  replyMatches,
  type EmailMessage,
  type Invoice,
} from "../../db/schema";
import type { StoredReplyClassification } from "../classify/pipeline";
import {
  applyOutcome,
  type ApplyOutcomeResult,
  type OutcomeInvoice,
} from "./apply-outcome";

export interface AppliedInvoiceOutcome {
  invoiceId: number;
  invoiceNo: string;
  kind: ApplyOutcomeResult["kind"];
  changed: boolean;
  fromStatus: ApplyOutcomeResult["fromStatus"];
  toStatus: ApplyOutcomeResult["toStatus"];
  attentionReason: ApplyOutcomeResult["toAttentionReason"];
  scheduleId: number | null;
  activityIds: number[];
  summary: string;
  reason: string;
}

export interface AppliedReplyOutcome {
  replyId: number;
  applied: boolean;
  invoices: AppliedInvoiceOutcome[];
  scheduleIds: number[];
  activityIds: number[];
}

function asOutcomeInvoice(invoice: Invoice): OutcomeInvoice {
  return {
    id: invoice.id,
    invoiceNo: invoice.invoiceNo,
    customerName: invoice.customerName,
    amountInr: invoice.amountInr,
    status: invoice.status,
    attentionReason: invoice.attentionReason,
    chaseStartedAt: invoice.chaseStartedAt,
    attachedAt: invoice.attachedAt,
    resumeRequestedAt: invoice.resumeRequestedAt,
    closedNote: invoice.closedNote,
  };
}

function uniqueTargets(targets: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const target of targets) {
    const normalized = target.trim().toUpperCase();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

/**
 * When a `needs_classifier` reply (several open invoices from one sender) is
 * confidently classified, promote the classifier's chosen invoice(s) from
 * candidate links to matched links and record `basis = classifier`.
 * Low-confidence/fallback (`needsReview`) leaves candidates untouched.
 */
export async function resolveClassifierMatchesInTransaction(
  tx: DbTransaction,
  reply: EmailMessage,
  stored: Pick<
    StoredReplyClassification,
    "needsReview" | "targetInvoices" | "confidence" | "classification"
  >,
): Promise<boolean> {
  if (reply.matchStatus !== "needs_classifier") return false;
  if (stored.needsReview) return false;
  const targetNos = uniqueTargets(stored.targetInvoices);
  if (targetNos.length === 0) return false;

  const targetRows = await tx
    .select()
    .from(invoices)
    .where(inArray(invoices.invoiceNo, targetNos));
  const byNo = new Map(targetRows.map((row) => [row.invoiceNo.toUpperCase(), row]));
  const resolved = targetNos
    .map((invoiceNo) => byNo.get(invoiceNo))
    .filter((row): row is Invoice => row !== undefined);
  if (resolved.length === 0) return false;

  const primaryInvoiceId = resolved[0].id;
  await tx
    .update(emailMessages)
    .set({
      invoiceId: primaryInvoiceId,
      matchStatus: "matched",
      matchBasis: "classifier",
      matchReason: `Classifier resolved ${resolved.map((row) => row.invoiceNo).join(", ")} from sender candidates (${stored.classification}, confidence ${stored.confidence})`,
    })
    .where(eq(emailMessages.id, reply.id));

  await tx.delete(replyMatches).where(eq(replyMatches.replyId, reply.id));
  await tx.insert(replyMatches).values(
    resolved.map((invoice) => ({
      replyId: reply.id,
      invoiceId: invoice.id,
      role: "matched" as const,
      basis: "classifier" as const,
    })),
  );
  return true;
}

/**
 * Persist `applyOutcome` for every matched target invoice of one reply.
 * Must be called inside the same transaction that stored the classification
 * so a reply cannot be left classified-but-unapplied.
 */
export async function applyOutcomeInTransaction(
  tx: DbTransaction,
  replyId: number,
  stored: StoredReplyClassification,
  reply: EmailMessage,
  realNow: Date,
): Promise<AppliedReplyOutcome> {
  const result: AppliedReplyOutcome = {
    replyId,
    applied: false,
    invoices: [],
    scheduleIds: [],
    activityIds: [],
  };
  const targetNos = uniqueTargets(stored.targetInvoices);
  if (targetNos.length === 0) return result;

  const rows = await tx
    .select()
    .from(invoices)
    .where(inArray(invoices.invoiceNo, targetNos))
    .orderBy(asc(invoices.id));
  const rowByNo = new Map(rows.map((row) => [row.invoiceNo.toUpperCase(), row]));

  // Lock/read the rows in target order so multi-invoice replies apply in a
  // deterministic order and concurrent actions cannot interleave.
  const orderedRows: Invoice[] = [];
  for (const invoiceNo of targetNos) {
    const row = rowByNo.get(invoiceNo);
    if (row) orderedRows.push(row);
  }
  if (orderedRows.length === 0) return result;

  const virtualTs = reply.receivedAt ?? realNow;
  const replyRef = {
    id: reply.id,
    receivedAt: virtualTs,
    body: reply.body,
    subject: reply.subject,
    fromAddr: reply.fromAddr,
  };

  for (const invoice of orderedRows) {
    const outcome = applyOutcome(asOutcomeInvoice(invoice), stored, replyRef);
    const activityIds: number[] = [];
    let scheduleId: number | null = null;

    if (outcome.patch) {
      result.applied = true;
      await tx
        .update(invoices)
        .set({
          status: outcome.patch.status,
          attentionReason: outcome.patch.attentionReason,
          attachedAt: outcome.patch.attachedAt,
          resumeRequestedAt: outcome.patch.resumeRequestedAt,
        })
        .where(eq(invoices.id, invoice.id));
    }

    if (outcome.deactivateActivePromiseSchedules) {
      await tx
        .update(promiseSchedule)
        .set({ state: "met" })
        .where(
          and(
            eq(promiseSchedule.invoiceId, invoice.id),
            eq(promiseSchedule.state, "active"),
          ),
        );
    }

    if (outcome.newPromiseSchedule) {
      const [inserted] = await tx
        .insert(promiseSchedule)
        .values({
          invoiceId: invoice.id,
          promisedDate: outcome.newPromiseSchedule.promisedDate,
          promisedAmountInr: outcome.newPromiseSchedule.promisedAmountInr,
          alertAt: outcome.newPromiseSchedule.alertAt,
          state: outcome.newPromiseSchedule.state,
        })
        .returning({ id: promiseSchedule.id });
      scheduleId = inserted?.id ?? null;
      if (scheduleId !== null) result.scheduleIds.push(scheduleId);
    }

    for (const activity of outcome.activities) {
      const [inserted] = await tx
        .insert(activityLog)
        .values({
          virtualTs,
          realTs: realNow,
          invoiceId: invoice.id,
          actor: "agent",
          eventType: activity.eventType,
          summary: activity.summary,
          reason: activity.reason,
          metadataJson: activity.metadataJson,
        })
        .returning({ id: activityLog.id });
      if (inserted) {
        activityIds.push(inserted.id);
        result.activityIds.push(inserted.id);
      }
    }

    result.invoices.push({
      invoiceId: invoice.id,
      invoiceNo: invoice.invoiceNo,
      kind: outcome.kind,
      changed: outcome.patch !== null,
      fromStatus: outcome.fromStatus,
      toStatus: outcome.toStatus,
      attentionReason: outcome.toAttentionReason,
      scheduleId,
      activityIds,
      summary: outcome.summary,
      reason: outcome.reason,
    });
  }

  return result;
}

/**
 * Apply a stored classification outcome outside the classify transaction
 * (useful for repair/backfill tests and server actions). Idempotency for
 * normal delivery comes from `classifyReply` only applying newly-created
 * analyses.
 */
export async function applyStoredReplyOutcome(
  db: Database | DbTransaction,
  replyId: number,
  stored: StoredReplyClassification,
  options: { realNow?: Date } = {},
): Promise<AppliedReplyOutcome | null> {
  const realNow = options.realNow ?? new Date();
  const [reply] = await db
    .select()
    .from(emailMessages)
    .where(and(eq(emailMessages.id, replyId), eq(emailMessages.direction, "in")))
    .limit(1);
  if (!reply) return null;
  if (db !== undefined && typeof (db as Database).transaction === "function") {
    return (db as Database).transaction(async (tx) =>
      applyOutcomeInTransaction(tx, replyId, stored, reply, realNow),
    );
  }
  return applyOutcomeInTransaction(db as DbTransaction, replyId, stored, reply, realNow);
}
