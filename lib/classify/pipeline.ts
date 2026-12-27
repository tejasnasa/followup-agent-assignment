import { and, asc, eq, isNull } from "drizzle-orm";

import type { Database } from "../../db";
import {
  activityLog,
  emailMessages,
  invoices,
  replyAnalysis,
  replyMatches,
  runs,
  type ReplyAnalysis,
} from "../../db/schema";
import { virtualNow } from "../clock";
import { SchedulerError } from "../errors";
import {
  ingestInboundMessage,
  type IngestInboundOptions,
  type IngestInboundResult,
} from "../inbound/ingest";
import type { InboundMessageInput } from "../inbound/types";
import { DEFAULT_DEEPSEEK_MODEL } from "./config";
import {
  createDeepSeekClassifierFromEnv,
  fallbackClassificationResult,
} from "./deepseek";
import { resolvePromisedDate } from "./dates";
import { emptyTokenUsage } from "./pricing";
import {
  applyOutcomeInTransaction,
  resolveClassifierMatchesInTransaction,
  type AppliedReplyOutcome,
} from "../outcomes/persist";
import type {
  ClassificationResult,
  ClassifierFallback,
  ClassifierInvoiceContext,
  ClassifierUsage,
  ClassifyReplyInput,
  ClassifyReplyOptions,
  ReplyClassifier,
} from "./types";

export interface StoredReplyClassification {
  replyId: number;
  classification: ClassificationResult["classification"];
  confidence: number;
  targetInvoices: string[];
  promisedDateRaw: string | null;
  promisedDate: string | null;
  promisedDateApproximate: boolean;
  promisedDatePast: boolean;
  promisedAmountInr: number | null;
  paidClaimAmountInr: number | null;
  reasonText: string;
  secondarySignals: string[];
  quotedEvidence: string;
  needsReview: boolean;
  model: string;
  fallback: ClassifierFallback;
  usage: ClassifierUsage;
  attempts: number;
  errors: string[];
}

export interface ClassifyReplyResult {
  replyId: number;
  classification: StoredReplyClassification;
  created: boolean;
  activityId: number | null;
  /** Phase 6 invoice transitions/schedules/activities applied for this reply. */
  outcome: AppliedReplyOutcome | null;
}

export interface IngestAndClassifyResult extends IngestInboundResult {
  classification: ClassifyReplyResult | null;
}

export interface IngestAndClassifyOptions extends IngestInboundOptions {
  classifier?: ReplyClassifier;
  /** Set false to ingest/match only (Phase 4 behaviour). */
  classify?: boolean;
  forceClassify?: boolean;
}

export interface ClassifyPendingOptions extends ClassifyReplyOptions {
  limit?: number;
}

export interface ClassifyPendingResult {
  processed: number;
  classified: number;
  failed: number;
  replyIds: number[];
  classifications: ClassifyReplyResult[];
  errors: { replyId: number; message: string }[];
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function metaOf(row: ReplyAnalysis): Record<string, unknown> {
  return recordOf(recordOf(row.modelRawJson)._meta);
}

function usageFromMeta(meta: Record<string, unknown>, model: string): ClassifierUsage {
  const raw = recordOf(meta.usage);
  const num = (key: string) =>
    typeof raw[key] === "number" && Number.isFinite(raw[key]) ? (raw[key] as number) : 0;
  const usage: ClassifierUsage = {
    ...emptyTokenUsage(),
    promptTokens: num("promptTokens"),
    completionTokens: num("completionTokens"),
    totalTokens: num("totalTokens"),
    model: typeof raw.model === "string" ? raw.model : model,
    calls: num("calls"),
    costUsd: num("costUsd"),
  };
  if (typeof raw.promptCacheHitTokens === "number") {
    usage.promptCacheHitTokens = raw.promptCacheHitTokens;
  }
  if (typeof raw.promptCacheMissTokens === "number") {
    usage.promptCacheMissTokens = raw.promptCacheMissTokens;
  }
  return usage;
}

function rowToStoredClassification(row: ReplyAnalysis): StoredReplyClassification {
  const meta = metaOf(row);
  const model = typeof meta.model === "string" ? meta.model : DEFAULT_DEEPSEEK_MODEL;
  const fallback: ClassifierFallback =
    meta.fallback === "schema" ||
    meta.fallback === "low_confidence" ||
    meta.fallback === "provider" ||
    meta.fallback === "missing_api_key"
      ? meta.fallback
      : "none";
  const resolvedMeta = recordOf(meta.resolvedDate);
  return {
    replyId: row.replyId,
    classification: row.classification,
    confidence: row.confidence,
    targetInvoices: Array.isArray(row.matchedInvoicesJson) ? row.matchedInvoicesJson : [],
    promisedDateRaw: row.promisedDateRaw,
    promisedDate: row.promisedDate,
    promisedDateApproximate: row.promisedDateApproximate,
    promisedDatePast:
      typeof resolvedMeta.isPast === "boolean" ? resolvedMeta.isPast : false,
    promisedAmountInr: row.promisedAmountInr,
    paidClaimAmountInr: row.paidClaimedAmountInr,
    reasonText: row.reasonText ?? "",
    secondarySignals: Array.isArray(row.secondarySignalsJson)
      ? row.secondarySignalsJson
      : [],
    quotedEvidence: row.quotedEvidence ?? "",
    needsReview: row.needsReview,
    model,
    fallback,
    usage: usageFromMeta(meta, model),
    attempts: typeof meta.attempts === "number" ? meta.attempts : 0,
    errors: Array.isArray(meta.errors)
      ? meta.errors.filter((item): item is string => typeof item === "string")
      : [],
  };
}

export async function getReplyClassification(
  db: Database,
  replyId: number,
): Promise<StoredReplyClassification | null> {
  const [row] = await db
    .select()
    .from(replyAnalysis)
    .where(eq(replyAnalysis.replyId, replyId))
    .limit(1);
  return row ? rowToStoredClassification(row) : null;
}

function buildModelRawJson(
  result: ClassificationResult,
  storedTargetInvoices: string[],
  rawContent: string | null,
): Record<string, unknown> {
  const output = result.rawOutput
    ? {
        classification: result.rawOutput.classification,
        confidence: result.rawOutput.confidence,
        target_invoices: result.rawOutput.target_invoices,
        promised_date_raw: result.rawOutput.promised_date_raw,
        promised_amount_inr: result.rawOutput.promised_amount_inr,
        paid_claim_amount_inr: result.rawOutput.paid_claim_amount_inr,
        reason_text: result.rawOutput.reason_text,
        secondary_signals: result.rawOutput.secondary_signals,
        quoted_evidence: result.rawOutput.quoted_evidence,
      }
    : {
        classification: result.classification,
        confidence: result.confidence,
        target_invoices: result.targetInvoices,
        promised_date_raw: result.promisedDateRaw,
        promised_amount_inr: result.promisedAmountInr,
        paid_claim_amount_inr: result.paidClaimAmountInr,
        reason_text: result.reasonText,
        secondary_signals: result.secondarySignals,
        quoted_evidence: result.quotedEvidence,
      };
  return {
    ...output,
    _meta: {
      provider: "deepseek",
      model: result.model,
      fallback: result.fallback,
      needsReview: result.needsReview,
      attempts: result.attempts,
      usage: result.usage,
      errors: result.errors,
      resolvedDate: result.resolvedPromisedDate,
      rawContent,
      storedTargetInvoices,
    },
  };
}

function resolveReplyReceivedAt(options: ClassifyReplyOptions, fallback: Date): Date {
  if (options.receivedAt === undefined || options.receivedAt === null) return fallback;
  const date =
    options.receivedAt instanceof Date
      ? options.receivedAt
      : new Date(options.receivedAt);
  if (Number.isNaN(date.getTime())) {
    throw new SchedulerError("INVALID_REPLY", "receivedAt must be a valid date", 400);
  }
  return date;
}

/**
 * Classify one already-ingested inbound reply, persist `reply_analysis`, and
 * log a `reply_classified` activity entry. Idempotent: an existing analysis is
 * returned without another model call unless `force: true`.
 */
export async function classifyReply(
  db: Database,
  replyId: number,
  options: ClassifyReplyOptions = {},
): Promise<ClassifyReplyResult> {
  const realNow = options.realNow ?? new Date();
  const [reply] = await db
    .select()
    .from(emailMessages)
    .where(and(eq(emailMessages.id, replyId), eq(emailMessages.direction, "in")))
    .limit(1);
  if (!reply) {
    throw new SchedulerError("REPLY_NOT_FOUND", `Inbound reply ${replyId} was not found`, 404);
  }

  if (!options.force) {
    const existing = await getReplyClassification(db, replyId);
    if (existing) {
      return { replyId, classification: existing, created: false, activityId: null, outcome: null };
    }
  }

  const linkedRows = await db
    .select({
      invoice: invoices,
      role: replyMatches.role,
      matchId: replyMatches.id,
    })
    .from(replyMatches)
    .innerJoin(invoices, eq(replyMatches.invoiceId, invoices.id))
    .where(eq(replyMatches.replyId, replyId))
    .orderBy(asc(replyMatches.id));

  // Defensive fallback if an older row has only email_messages.invoice_id.
  if (linkedRows.length === 0 && reply.invoiceId !== null) {
    const [primary] = await db
      .select()
      .from(invoices)
      .where(eq(invoices.id, reply.invoiceId))
      .limit(1);
    if (primary) {
      linkedRows.push({ invoice: primary, role: "matched", matchId: 0 });
    }
  }

  const seenInvoiceIds = new Set<number>();
  const contextInvoices: ClassifierInvoiceContext[] = [];
  for (const linked of linkedRows) {
    if (seenInvoiceIds.has(linked.invoice.id)) continue;
    seenInvoiceIds.add(linked.invoice.id);
    contextInvoices.push({
      id: linked.invoice.id,
      invoiceNo: linked.invoice.invoiceNo,
      customerName: linked.invoice.customerName,
      amountInr: linked.invoice.amountInr,
      dueDate: linked.invoice.dueDate,
      invoiceDate: linked.invoice.invoiceDate,
      status: linked.invoice.status,
      contactName: linked.invoice.contactName,
    });
  }

  let receivedAtDate: Date;
  if (options.receivedAt !== undefined && options.receivedAt !== null) {
    receivedAtDate = resolveReplyReceivedAt(options, reply.receivedAt ?? realNow);
  } else if (reply.receivedAt) {
    receivedAtDate = reply.receivedAt;
  } else {
    const [activeRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.status, "active"))
      .limit(1);
    receivedAtDate = activeRun ? virtualNow(activeRun, realNow) : realNow;
  }

  const classifyInput: ClassifyReplyInput = {
    replyId,
    from: reply.fromAddr,
    subject: reply.subject,
    body: reply.body,
    receivedAt: receivedAtDate,
    invoices: contextInvoices,
  };

  let classifier: ReplyClassifier | undefined = options.classifier;
  let result: ClassificationResult;
  if (!classifier) {
    try {
      classifier = createDeepSeekClassifierFromEnv();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result = fallbackClassificationResult({
        model: process.env.DEEPSEEK_MODEL?.trim() || DEFAULT_DEEPSEEK_MODEL,
        input: classifyInput,
        fallback: "missing_api_key",
        error: message,
      });
    }
  }

  if (classifier) {
    try {
      result = await classifier.classify(classifyInput);
    } catch (error) {
      result = fallbackClassificationResult({
        model: classifier.model ?? DEFAULT_DEEPSEEK_MODEL,
        input: classifyInput,
        fallback: "provider",
        error: `classifier error: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  } else {
    // Assigned in the catch above; keeps TypeScript definite-assignment happy.
    result = fallbackClassificationResult({
      model: process.env.DEEPSEEK_MODEL?.trim() || DEFAULT_DEEPSEEK_MODEL,
      input: classifyInput,
      fallback: "missing_api_key",
      error: "DEEPSEEK_API_KEY is not configured",
    });
  }

  const allowedInvoiceNos = new Set(
    contextInvoices.map((invoice) => invoice.invoiceNo.toUpperCase()),
  );
  const filteredModelTargets = result.targetInvoices
    .map((invoiceNo) => invoiceNo.trim().toUpperCase())
    .filter((invoiceNo) => allowedInvoiceNos.has(invoiceNo));
  const linkedMatchedInvoiceNos = linkedRows
    .filter((linked) => linked.role === "matched")
    .map((linked) => linked.invoice.invoiceNo.toUpperCase());
  const storedTargetInvoices =
    linkedMatchedInvoiceNos.length > 0
      ? [...new Set(linkedMatchedInvoiceNos)]
      : result.needsReview
        ? []
        : [...new Set(filteredModelTargets)];

  const resolvedDate =
    result.promisedDateRaw !== null
      ? resolvePromisedDate(result.promisedDateRaw, receivedAtDate)
      : null;
  const confidence = Math.min(1, Math.max(0, result.confidence));
  const reasonText = result.reasonText.slice(0, 1000);
  const modelRawJson = buildModelRawJson(result, storedTargetInvoices, result.rawContent);

  const stored: StoredReplyClassification = {
    replyId,
    classification: result.classification,
    confidence,
    targetInvoices: storedTargetInvoices,
    promisedDateRaw: result.promisedDateRaw,
    promisedDate: resolvedDate?.date ?? null,
    promisedDateApproximate: resolvedDate?.approximate ?? false,
    promisedDatePast: resolvedDate?.isPast ?? false,
    promisedAmountInr: result.promisedAmountInr,
    paidClaimAmountInr: result.paidClaimAmountInr,
    reasonText,
    secondarySignals: result.secondarySignals,
    quotedEvidence: result.quotedEvidence,
    needsReview: result.needsReview,
    model: result.model,
    fallback: result.fallback,
    usage: result.usage,
    attempts: result.attempts,
    errors: result.errors,
  };

  const values = {
    replyId,
    classification: stored.classification,
    confidence: stored.confidence,
    promisedDateRaw: stored.promisedDateRaw,
    promisedDate: stored.promisedDate,
    promisedDateApproximate: stored.promisedDateApproximate,
    promisedAmountInr: stored.promisedAmountInr,
    paidClaimedAmountInr: stored.paidClaimAmountInr,
    matchedInvoicesJson: stored.targetInvoices,
    reasonText: stored.reasonText,
    secondarySignalsJson: stored.secondarySignals,
    quotedEvidence: stored.quotedEvidence,
    needsReview: stored.needsReview,
    modelRawJson,
  };
  const setValues = {
    classification: values.classification,
    confidence: values.confidence,
    promisedDateRaw: values.promisedDateRaw,
    promisedDate: values.promisedDate,
    promisedDateApproximate: values.promisedDateApproximate,
    promisedAmountInr: values.promisedAmountInr,
    paidClaimedAmountInr: values.paidClaimedAmountInr,
    matchedInvoicesJson: values.matchedInvoicesJson,
    reasonText: values.reasonText,
    secondarySignalsJson: values.secondarySignalsJson,
    quotedEvidence: values.quotedEvidence,
    needsReview: values.needsReview,
    modelRawJson: values.modelRawJson,
  };

  const primaryInvoiceId = reply.invoiceId ?? linkedRows[0]?.invoice.id ?? null;
  const targetsLabel =
    stored.targetInvoices.length > 0
      ? stored.targetInvoices.join(", ")
      : "no matched invoice";
  const summary = `Reply classified as ${stored.classification} (${Math.round(stored.confidence * 100)}% confidence) for ${targetsLabel}${stored.needsReview ? " — needs human review" : ""}`;
  const virtualTs = reply.receivedAt ?? receivedAtDate;
  const metadata = {
    replyId,
    classification: stored.classification,
    confidence: stored.confidence,
    targetInvoices: stored.targetInvoices,
    promisedDateRaw: stored.promisedDateRaw,
    promisedDate: stored.promisedDate,
    promisedDateApproximate: stored.promisedDateApproximate,
    promisedDatePast: stored.promisedDatePast,
    promisedAmountInr: stored.promisedAmountInr,
    paidClaimAmountInr: stored.paidClaimAmountInr,
    secondarySignals: stored.secondarySignals,
    quotedEvidence: stored.quotedEvidence,
    needsReview: stored.needsReview,
    model: stored.model,
    fallback: stored.fallback,
    attempts: stored.attempts,
    costUsd: stored.usage.costUsd,
    usage: stored.usage,
  };

  let outcome: AppliedReplyOutcome | null = null;
  const activityId = await db.transaction(async (tx) => {
    await tx
      .insert(replyAnalysis)
      .values(values)
      .onConflictDoUpdate({
        target: replyAnalysis.replyId,
        set: setValues,
      });
    await resolveClassifierMatchesInTransaction(tx, reply, stored);
    const rows = await tx
      .insert(activityLog)
      .values({
        virtualTs,
        realTs: realNow,
        invoiceId: primaryInvoiceId,
        actor: "agent",
        eventType: "reply_classified",
        summary,
        reason: stored.reasonText,
        metadataJson: metadata,
      })
      .returning({ id: activityLog.id });
    outcome = await applyOutcomeInTransaction(tx, replyId, stored, reply, realNow);
    return rows[0]?.id ?? null;
  });

  return { replyId, classification: stored, created: true, activityId, outcome };
}

/**
 * Shared production entry point for simulator/CLI/IMAP replies: ingest+match
 * first (so no reply is lost even if the classifier is down), then classify.
 * Duplicate deliveries return the already-stored classification with no new
 * model call or activity entry.
 */
export async function ingestAndClassifyReply(
  db: Database,
  input: InboundMessageInput,
  options: IngestAndClassifyOptions = {},
): Promise<IngestAndClassifyResult> {
  const ingested = await ingestInboundMessage(db, input, {
    realNow: options.realNow,
    receivedAt: options.receivedAt,
  });
  if (options.classify === false || ingested.replyId === null) {
    return { ...ingested, classification: null };
  }

  if (ingested.status === "duplicate") {
    const existing = await getReplyClassification(db, ingested.replyId);
    if (existing) {
      return {
        ...ingested,
        classification: {
          replyId: ingested.replyId,
          classification: existing,
          created: false,
          activityId: null,
          outcome: null,
        },
      };
    }
  }

  const classification = await classifyReply(db, ingested.replyId, {
    classifier: options.classifier,
    force: options.forceClassify,
    realNow: options.realNow,
    receivedAt: options.receivedAt,
  });
  return { ...ingested, classification };
}

/** Classify inbound replies that have no `reply_analysis` row yet (bounded). */
export async function classifyPendingReplies(
  db: Database,
  options: ClassifyPendingOptions = {},
): Promise<ClassifyPendingResult> {
  const limit = Math.max(1, Math.min(50, options.limit ?? 10));
  const rows = await db
    .select({ id: emailMessages.id })
    .from(emailMessages)
    .leftJoin(replyAnalysis, eq(replyAnalysis.replyId, emailMessages.id))
    .where(and(eq(emailMessages.direction, "in"), isNull(replyAnalysis.replyId)))
    .orderBy(asc(emailMessages.id))
    .limit(limit);

  const result: ClassifyPendingResult = {
    processed: 0,
    classified: 0,
    failed: 0,
    replyIds: [],
    classifications: [],
    errors: [],
  };
  for (const row of rows) {
    result.processed += 1;
    result.replyIds.push(row.id);
    try {
      const classified = await classifyReply(db, row.id, options);
      result.classifications.push(classified);
      if (classified.created) result.classified += 1;
    } catch (error) {
      result.failed += 1;
      result.errors.push({
        replyId: row.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}
