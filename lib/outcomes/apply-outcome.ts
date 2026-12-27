import { DAY_MS } from "../clock";
import type {
  AttentionReason,
  InvoiceStatus,
  PromiseState,
  ReplyClassification,
} from "../domain";

/**
 * Phase 6 outcome engine.
 *
 * `applyOutcome` is deliberately pure: given the current invoice state, the
 * stored classification/analysis of one inbound reply, and the reply itself,
 * it plans the invoice transition, promise schedule changes and activity
 * entries. Persistence and the workspace actions live in sibling modules.
 *
 * The engine is "latest reply wins": a newer actionable reply can supersede a
 * prior dispute / promise / says-paid item, while `paid` and `closed` invoices
 * are terminal and are never reopened automatically.
 */

export const DAY_MS_PROMISE_CHASE_FOR_DATE = 3 * DAY_MS;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export interface OutcomeInvoice {
  id: number;
  invoiceNo: string;
  customerName: string;
  amountInr: number;
  status: InvoiceStatus;
  attentionReason: AttentionReason | null;
  chaseStartedAt?: Date | null;
  attachedAt?: Date | null;
  resumeRequestedAt?: Date | null;
  closedNote?: string | null;
}

export interface OutcomeAnalysis {
  replyId?: number;
  classification: ReplyClassification;
  confidence: number;
  promisedDateRaw: string | null;
  promisedDate: string | null;
  promisedDateApproximate?: boolean;
  /** True when the resolved promised date is before the reply receipt date (IST). */
  promisedDatePast: boolean;
  promisedAmountInr: number | null;
  paidClaimAmountInr: number | null;
  reasonText: string;
  secondarySignals: string[];
  quotedEvidence?: string;
  needsReview: boolean;
  targetInvoices?: string[];
}

export interface OutcomeReply {
  id: number;
  receivedAt: Date;
  body?: string;
  subject?: string;
  fromAddr?: string;
}

export type OutcomeActivityEvent =
  | "status_changed"
  | "handed_over"
  | "promise_date_passed";

export interface OutcomeActivityPlan {
  eventType: OutcomeActivityEvent;
  summary: string;
  reason: string;
  metadataJson: Record<string, unknown>;
}

export interface OutcomePromiseSchedulePlan {
  promisedDate: string | null;
  promisedAmountInr: number | null;
  alertAt: Date;
  state: PromiseState;
}

export interface OutcomeInvoicePatch {
  status: InvoiceStatus;
  attentionReason: AttentionReason | null;
  attachedAt: Date | null;
  resumeRequestedAt: Date | null;
}

export type OutcomeKind =
  | "promise"
  | "promise_date_passed"
  | "dispute"
  | "paid"
  | "other"
  | "ignored_terminal";

export interface ApplyOutcomeResult {
  kind: OutcomeKind;
  invoiceId: number;
  invoiceNo: string;
  classification: ReplyClassification;
  changed: boolean;
  fromStatus: InvoiceStatus;
  fromAttentionReason: AttentionReason | null;
  toStatus: InvoiceStatus;
  toAttentionReason: AttentionReason | null;
  patch: OutcomeInvoicePatch | null;
  /** Existing active promise rows for the invoice become `met` before any new row is inserted. */
  deactivateActivePromiseSchedules: boolean;
  newPromiseSchedule: OutcomePromiseSchedulePlan | null;
  activities: OutcomeActivityPlan[];
  /** Safe, human-readable summary used by tests/UI helpers. */
  summary: string;
  reason: string;
  needsReview: boolean;
}

/**
 * 09:00 Asia/Kolkata on a `YYYY-MM-DD` date expressed as an instant.
 * 09:00 IST is 03:30 UTC.
 */
export function promisedDateAlertAt(promisedDate: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(promisedDate.trim());
  if (!match) {
    throw new Error(`Invalid promised date "${promisedDate}" (expected YYYY-MM-DD)`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utcMidnight = Date.UTC(year, month - 1, day);
  // 09:00 IST = 03:30 UTC on the same calendar date.
  return new Date(utcMidnight + (9 * 60 - IST_OFFSET_MS / 60_000) * 60_000);
}

/** Current date in IST as YYYY-MM-DD for a given instant. */
export function istDateString(instant: Date): string {
  return new Date(instant.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function moneyLabel(amountInr: number | null): string | null {
  if (amountInr === null || !Number.isFinite(amountInr)) return null;
  return `INR ${Math.round(amountInr).toLocaleString("en-IN")}`;
}

/**
 * Pull a UTR / transaction reference out of the customer's reply when one is
 * present, so the workspace "says paid" reason carries it even if the model
 * summary omitted it.
 */
export function extractPaymentReference(body: string | undefined): string | null {
  if (!body) return null;
  const patterns = [
    /\bUTR\b\s*(?:no\.?|number|#|:|[-])?\s*[:#-]?\s*([A-Z0-9][A-Z0-9/-]{5,})/i,
    /\b(?:ref(?:erence)?|txn|transaction|payment\s+ref)\s*(?:no\.?|number|id|#|:|[-])?\s*[:#-]?\s*([A-Z0-9][A-Z0-9/-]{4,})/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(body);
    if (match?.[1]) return match[1].replace(/[.,;)]+$/, "");
  }
  return null;
}

function baseMetadata(
  invoice: OutcomeInvoice,
  analysis: OutcomeAnalysis,
  reply: OutcomeReply,
): Record<string, unknown> {
  return {
    replyId: analysis.replyId ?? reply.id,
    invoiceNo: invoice.invoiceNo,
    customerName: invoice.customerName,
    classification: analysis.classification,
    confidence: analysis.confidence,
    promisedDateRaw: analysis.promisedDateRaw,
    promisedDate: analysis.promisedDate,
    promisedDateApproximate: analysis.promisedDateApproximate ?? false,
    promisedDatePast: analysis.promisedDatePast,
    promisedAmountInr: analysis.promisedAmountInr,
    paidClaimedAmountInr: analysis.paidClaimAmountInr,
    secondarySignals: analysis.secondarySignals,
    needsReview: analysis.needsReview,
    receivedAt: reply.receivedAt.toISOString(),
  };
}

function statusActivity(args: {
  fromStatus: InvoiceStatus;
  toStatus: InvoiceStatus;
  fromAttention: AttentionReason | null;
  toAttention: AttentionReason | null;
  invoice: OutcomeInvoice;
  analysis: OutcomeAnalysis;
  reply: OutcomeReply;
  extraMetadata?: Record<string, unknown>;
  reason?: string;
}): OutcomeActivityPlan {
  const { invoice, analysis, reply, fromStatus, toStatus, fromAttention, toAttention } = args;
  const reason = args.reason ?? (analysis.reasonText || `${analysis.classification} reply received`);
  const summary =
    fromStatus === toStatus && fromAttention === toAttention
      ? `Updated ${analysis.classification} outcome for ${invoice.invoiceNo} \u2014 ${invoice.customerName}`
      : `Status changed: ${fromStatus} \u2192 ${toStatus} for ${invoice.invoiceNo} \u2014 ${invoice.customerName}`;
  return {
    eventType: "status_changed",
    summary,
    reason,
    metadataJson: {
      ...baseMetadata(invoice, analysis, reply),
      fromStatus,
      toStatus,
      fromAttentionReason: fromAttention,
      toAttentionReason: toAttention,
      ...args.extraMetadata,
    },
  };
}

function handedOverActivity(args: {
  invoice: OutcomeInvoice;
  analysis: OutcomeAnalysis;
  reply: OutcomeReply;
  attentionReason: AttentionReason;
  reason?: string;
  extraMetadata?: Record<string, unknown>;
}): OutcomeActivityPlan {
  const { invoice, analysis, reply, attentionReason } = args;
  const label =
    attentionReason === "says_paid"
      ? "says paid"
      : attentionReason === "dispute"
        ? "dispute"
        : attentionReason === "promise_date_passed"
          ? "promise date passed"
          : "no reply";
  return {
    eventType: "handed_over",
    summary: `Handed over ${invoice.invoiceNo} to workspace: ${label}`,
    reason: args.reason ?? (analysis.reasonText || `${analysis.classification} reply received`),
    metadataJson: {
      ...baseMetadata(invoice, analysis, reply),
      attentionReason,
      ...args.extraMetadata,
    },
  };
}

/**
 * Pure state transition for one invoice and one classified inbound reply.
 */
export function applyOutcome(
  invoice: OutcomeInvoice,
  analysis: OutcomeAnalysis,
  reply: OutcomeReply,
): ApplyOutcomeResult {
  const reasonText =
    analysis.reasonText?.trim() || `${analysis.classification} reply received`;
  const fromStatus = invoice.status;
  const fromAttentionReason = invoice.attentionReason;
  const metadata = baseMetadata(invoice, analysis, reply);

  const result = (args: {
    kind: OutcomeKind;
    toStatus: InvoiceStatus;
    toAttentionReason: AttentionReason | null;
    patch?: OutcomeInvoicePatch | null;
    deactivate?: boolean;
    newPromiseSchedule?: OutcomePromiseSchedulePlan | null;
    activities?: OutcomeActivityPlan[];
    summary: string;
    reason?: string;
  }): ApplyOutcomeResult => ({
    kind: args.kind,
    invoiceId: invoice.id,
    invoiceNo: invoice.invoiceNo,
    classification: analysis.classification,
    changed: args.patch !== null && args.patch !== undefined,
    fromStatus,
    fromAttentionReason,
    toStatus: args.toStatus,
    toAttentionReason: args.toAttentionReason,
    patch: args.patch ?? null,
    deactivateActivePromiseSchedules: args.deactivate ?? false,
    newPromiseSchedule: args.newPromiseSchedule ?? null,
    activities: args.activities ?? [],
    summary: args.summary,
    reason: args.reason ?? reasonText,
    needsReview: analysis.needsReview,
  });

  // `other` never changes state: chasing continues on the original playbook
  // schedule, and a handed-over item keeps its current state/reason. The reply
  // and classification are already logged by ingest/classify.
  if (analysis.classification === "other") {
    return result({
      kind: "other",
      toStatus: fromStatus,
      toAttentionReason: fromAttentionReason,
      summary: `${invoice.invoiceNo} stays ${fromStatus}; ${reasonText}`,
    });
  }

  // Human-confirmed paid and closed invoices are terminal. A late reply is
  // still ingested/classified/visible, but it does not silently reopen them.
  if (fromStatus === "paid" || fromStatus === "closed") {
    return result({
      kind: "ignored_terminal",
      toStatus: fromStatus,
      toAttentionReason: fromAttentionReason,
      summary: `${invoice.invoiceNo} is already ${fromStatus}; reply recorded without reopening`,
    });
  }

  if (analysis.classification === "promise_to_pay") {
    const promisedAmountInr = analysis.promisedAmountInr ?? invoice.amountInr;
    const promisedDate = analysis.promisedDate;
    const past = Boolean(analysis.promisedDatePast);
    const alertAt = promisedDate
      ? promisedDateAlertAt(promisedDate)
      : new Date(reply.receivedAt.getTime() + DAY_MS_PROMISE_CHASE_FOR_DATE);
    const toAttentionReason: AttentionReason | null = past
      ? "promise_date_passed"
      : null;
    const attachedAt = past ? reply.receivedAt : null;
    const patch: OutcomeInvoicePatch = {
      status: "promised",
      attentionReason: toAttentionReason,
      attachedAt,
      resumeRequestedAt: null,
    };

    const activities: OutcomeActivityPlan[] = [];
    const dateLabel = promisedDate
      ? ` by ${promisedDate}${analysis.promisedDateApproximate ? " (approx.)" : ""}`
      : " (no date; chase for a date in 3 days)";
    const amountLabel = moneyLabel(promisedAmountInr);
    activities.push(
      statusActivity({
        fromStatus,
        toStatus: patch.status,
        fromAttention: fromAttentionReason,
        toAttention: patch.attentionReason,
        invoice,
        analysis,
        reply,
        reason: `${reasonText} (promised${dateLabel}${amountLabel ? `; amount ${amountLabel}` : ""})`,
        extraMetadata: {
          promisedDate: promisedDate,
          promisedAmountInr,
          alertAt: alertAt.toISOString(),
          promisedAmountStatedInr: analysis.promisedAmountInr,
          claimedPaidAmountInr: analysis.paidClaimAmountInr,
          chaseForDate: promisedDate === null,
        },
      }),
    );

    if (past) {
      activities.push({
        eventType: "promise_date_passed",
        summary: `Promise date passed for ${invoice.invoiceNo} \u2014 ${invoice.customerName}`,
        reason: `Promised date ${promisedDate} is before the reply receipt date; handed over to workspace`,
        metadataJson: {
          ...metadata,
          attentionReason: "promise_date_passed",
          promisedDate,
          promisedAmountInr,
          alertAt: alertAt.toISOString(),
          immediate: true,
        },
      });
    }

    const scheduleSummary = promisedDate
      ? `${invoice.invoiceNo} promised payment by ${promisedDate}${amountLabel ? ` (${amountLabel})` : ""}`
      : `${invoice.invoiceNo} promised payment with no date \u2014 chase for a date at ${new Date(reply.receivedAt.getTime() + DAY_MS_PROMISE_CHASE_FOR_DATE).toISOString()}`;

    return result({
      kind: past ? "promise_date_passed" : "promise",
      toStatus: patch.status,
      toAttentionReason: patch.attentionReason,
      patch,
      deactivate: true,
      newPromiseSchedule: {
        promisedDate,
        promisedAmountInr,
        alertAt,
        state: past ? "alerted" : "active",
      },
      activities,
      summary: scheduleSummary,
    });
  }

  if (analysis.classification === "dispute") {
    const patch: OutcomeInvoicePatch = {
      status: "disputed",
      attentionReason: "dispute",
      attachedAt: reply.receivedAt,
      resumeRequestedAt: null,
    };
    const activities: OutcomeActivityPlan[] = [
      statusActivity({
        fromStatus,
        toStatus: patch.status,
        fromAttention: fromAttentionReason,
        toAttention: patch.attentionReason,
        invoice,
        analysis,
        reply,
        reason: reasonText,
      }),
      handedOverActivity({
        invoice,
        analysis,
        reply,
        attentionReason: "dispute",
        reason: reasonText,
      }),
    ];
    return result({
      kind: "dispute",
      toStatus: patch.status,
      toAttentionReason: patch.attentionReason,
      patch,
      deactivate: true,
      activities,
      summary: `${invoice.invoiceNo} disputed \u2014 ${reasonText}`,
    });
  }

  // classification === "paid"
  const claimed = analysis.paidClaimAmountInr;
  const claimedLabel = moneyLabel(claimed);
  let paidReason =
    claimedLabel && !reasonText.toLowerCase().includes(claimedLabel.toLowerCase())
      ? `${reasonText} (claimed amount ${claimedLabel})`
      : reasonText;
  const paymentReference = extractPaymentReference(reply.body);
  if (
    paymentReference &&
    !paidReason.toUpperCase().includes(paymentReference.toUpperCase())
  ) {
    paidReason = `${paidReason} (payment reference ${paymentReference})`;
  }
  const patch: OutcomeInvoicePatch = {
    status: "waiting_confirmation",
    attentionReason: "says_paid",
    attachedAt: reply.receivedAt,
    resumeRequestedAt: null,
  };
  const activities: OutcomeActivityPlan[] = [
    statusActivity({
      fromStatus,
      toStatus: patch.status,
      fromAttention: fromAttentionReason,
      toAttention: patch.attentionReason,
      invoice,
      analysis,
      reply,
      reason: paidReason,
      extraMetadata: {
        paidClaimedAmountInr: claimed,
      },
    }),
    handedOverActivity({
      invoice,
      analysis,
      reply,
      attentionReason: "says_paid",
      reason: paidReason,
      extraMetadata: {
        paidClaimedAmountInr: claimed,
      },
    }),
  ];
  return result({
    kind: "paid",
    toStatus: patch.status,
    toAttentionReason: patch.attentionReason,
    patch,
    deactivate: true,
    activities,
    summary: `${invoice.invoiceNo} says paid \u2014 ${paidReason}`,
    reason: paidReason,
  });
}
