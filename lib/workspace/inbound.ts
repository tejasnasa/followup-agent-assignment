import { asc, count, desc, eq, sql } from "drizzle-orm";

import type { Database } from "../../db";
import {
  emailMessages,
  invoices,
  replyAnalysis,
  replyMatches,
} from "../../db/schema";
import type {
  InboundSource,
  ReplyClassification,
  ReplyMatchStatus,
} from "../domain";

export interface InboundMatchSnapshot {
  invoiceNo: string;
  customerName: string;
  role: string;
  basis: string;
}

export interface InboundClassificationSnapshot {
  classification: ReplyClassification;
  confidence: number;
  targetInvoices: string[];
  promisedDateRaw: string | null;
  promisedDate: string | null;
  promisedDateApproximate: boolean;
  promisedDatePast: boolean;
  promisedAmountInr: number | null;
  paidClaimAmountInr: number | null;
  reasonText: string | null;
  secondarySignals: string[];
  quotedEvidence: string | null;
  needsReview: boolean;
  fallback: string;
}

/** One inbound customer reply, with its match outcome and classification. */
export interface InboundReplyRow {
  id: number;
  receivedAt: string;
  source: InboundSource | null;
  uid: number | null;
  fromAddr: string;
  subject: string;
  body: string;
  matchStatus: ReplyMatchStatus | null;
  matchBasis: string | null;
  matchReason: string | null;
  matches: InboundMatchSnapshot[];
  classification: InboundClassificationSnapshot | null;
}

export interface InboundReplyCounts {
  total: number;
  classified: number;
  needsReview: number;
  unmatched: number;
  needsClassifier: number;
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * Latest inbound replies, newest first. Unmatched / needs-classifier /
 * needs-review replies stay visible here so a human can pick them up — they
 * are logged by the agent (Phase 4) and shown in the workspace (Phase 7).
 */
export async function listInboundReplies(
  db: Database,
  options: { limit?: number } = {},
): Promise<{
  items: InboundReplyRow[];
  counts: InboundReplyCounts;
}> {
  const limit = Math.max(1, Math.min(1000, options.limit ?? 500));

  const [messageRows, matchRows, analysisRows, countRows, flaggedRows] =
    await Promise.all([
      db
        .select({
          id: emailMessages.id,
          receivedAt: emailMessages.receivedAt,
          source: emailMessages.source,
          uid: emailMessages.uid,
          fromAddr: emailMessages.fromAddr,
          subject: emailMessages.subject,
          body: emailMessages.body,
          matchStatus: emailMessages.matchStatus,
          matchBasis: emailMessages.matchBasis,
          matchReason: emailMessages.matchReason,
        })
        .from(emailMessages)
        .where(eq(emailMessages.direction, "in"))
        .orderBy(desc(emailMessages.receivedAt), desc(emailMessages.id))
        .limit(limit),
      db
        .select({
          replyId: replyMatches.replyId,
          role: replyMatches.role,
          basis: replyMatches.basis,
          invoiceNo: invoices.invoiceNo,
          customerName: invoices.customerName,
        })
        .from(replyMatches)
        .innerJoin(invoices, eq(replyMatches.invoiceId, invoices.id))
        .orderBy(asc(replyMatches.id)),
      db.select().from(replyAnalysis),
      db
        .select({
          total: count(),
          unmatched:
            sql<number>`count(*) filter (where ${emailMessages.matchStatus} = 'unmatched')`.mapWith(
              Number,
            ),
          needsClassifier:
            sql<number>`count(*) filter (where ${emailMessages.matchStatus} = 'needs_classifier')`.mapWith(
              Number,
            ),
        })
        .from(emailMessages)
        .where(eq(emailMessages.direction, "in")),
      db
        .select({
          total: count(),
          needsReview:
            sql<number>`count(*) filter (where ${replyAnalysis.needsReview})`.mapWith(
              Number,
            ),
        })
        .from(replyAnalysis),
    ]);

  const matchesByReply = new Map<number, InboundMatchSnapshot[]>();
  for (const match of matchRows) {
    const list = matchesByReply.get(match.replyId) ?? [];
    list.push({
      invoiceNo: match.invoiceNo,
      customerName: match.customerName,
      role: match.role,
      basis: match.basis,
    });
    matchesByReply.set(match.replyId, list);
  }

  const analysisByReply = new Map(analysisRows.map((row) => [row.replyId, row]));

  const items: InboundReplyRow[] = messageRows.map((message) => {
    const analysis = analysisByReply.get(message.id);
    const meta = analysis ? recordOf(recordOf(analysis.modelRawJson)._meta) : {};
    const resolved = recordOf(meta.resolvedDate);
    return {
      id: message.id,
      receivedAt: (message.receivedAt ?? new Date(0)).toISOString(),
      source: message.source,
      uid: message.uid,
      fromAddr: message.fromAddr,
      subject: message.subject,
      body: message.body,
      matchStatus: message.matchStatus,
      matchBasis: message.matchBasis,
      matchReason: message.matchReason,
      matches: matchesByReply.get(message.id) ?? [],
      classification: analysis
        ? {
            classification: analysis.classification,
            confidence: analysis.confidence,
            targetInvoices: analysis.matchedInvoicesJson ?? [],
            promisedDateRaw: analysis.promisedDateRaw,
            promisedDate: analysis.promisedDate,
            promisedDateApproximate: analysis.promisedDateApproximate,
            promisedDatePast:
              typeof resolved.isPast === "boolean" ? resolved.isPast : false,
            promisedAmountInr: analysis.promisedAmountInr,
            paidClaimAmountInr: analysis.paidClaimedAmountInr,
            reasonText: analysis.reasonText,
            secondarySignals: analysis.secondarySignalsJson ?? [],
            quotedEvidence: analysis.quotedEvidence,
            needsReview: analysis.needsReview,
            fallback: typeof meta.fallback === "string" ? meta.fallback : "none",
          }
        : null,
    };
  });

  return {
    items,
    counts: {
      total: Number(countRows[0]?.total ?? 0),
      classified: Number(flaggedRows[0]?.total ?? 0),
      needsReview: Number(flaggedRows[0]?.needsReview ?? 0),
      unmatched: Number(countRows[0]?.unmatched ?? 0),
      needsClassifier: Number(countRows[0]?.needsClassifier ?? 0),
    },
  };
}
