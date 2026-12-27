import { readFileSync } from "node:fs";
import path from "node:path";

import { and, asc, count, desc, eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import * as schema from "../db/schema";
import {
  activityLog,
  emailMessages,
  invoices,
  replyAnalysis,
  replyMatches,
} from "../db/schema";
import { seedPlanToDatabase } from "../db/seed";
import {
  DeepSeekClassifier,
  classifyPendingReplies,
  getReplyClassification,
  ingestAndClassifyReply,
  type ClassifierChatMessage,
  type ClassifierModelClient,
  type CompletionResult,
} from "../lib/classify";
import { loadSeedPlanFromFixtures } from "../lib/fixtures";
import {
  buildSampleReplyMessage,
  ingestInboundMessage,
  parseSampleReplies,
} from "../lib/inbound";
import { startRun } from "../lib/scheduler/run";
import { runTick } from "../lib/scheduler/tick";

const testUrl = process.env.TEST_DATABASE_URL;
const describeDb = testUrl ? describe : describe.skip;

const root = process.cwd();
const T0 = new Date("2026-12-26T00:00:00.000Z");
const OFF_PEAK = new Date("2026-12-26T12:00:00.000Z");
const plan = loadSeedPlanFromFixtures(root, { testInbox: "agent@verify.test" });
const fixtures = parseSampleReplies(
  readFileSync(path.join(root, "data", "sample_replies.md"), "utf8"),
);

function fixture(number: number) {
  const found = fixtures.find((item) => item.number === number);
  if (!found) throw new Error(`missing sample fixture ${number}`);
  return found;
}

function replyJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    classification: "promise_to_pay",
    confidence: 0.93,
    target_invoices: ["INV-101"],
    promised_date_raw: "30th December",
    promised_amount_inr: null,
    paid_claim_amount_inr: null,
    reason_text: "Will release payment by 30th December.",
    secondary_signals: [],
    quoted_evidence: "we will release the payment ... by 30th December",
    ...overrides,
  });
}

function completion(content: string): CompletionResult {
  return {
    content,
    usage: {
      promptTokens: 1000,
      completionTokens: 200,
      totalTokens: 1200,
      promptCacheHitTokens: 0,
      promptCacheMissTokens: 1000,
    },
    finishReason: "stop",
  };
}

class ScriptedClient implements ClassifierModelClient {
  readonly calls: ClassifierChatMessage[][] = [];
  private readonly responses: CompletionResult[];
  constructor(responses: CompletionResult[]) {
    this.responses = [...responses];
  }
  async complete(input: { messages: ClassifierChatMessage[] }): Promise<CompletionResult> {
    this.calls.push(input.messages);
    const next = this.responses.shift();
    if (!next) throw new Error("script exhausted");
    return next;
  }
}

describeDb("Phase 5 classification persistence + evaluation path against Postgres", () => {
  let pool: Pool;
  let db: NodePgDatabase<typeof schema>;

  beforeAll(async () => {
    pool = new Pool({ connectionString: testUrl, max: 5 });
    db = drizzle(pool, { schema });
    await migrate(db, { migrationsFolder: path.join(root, "drizzle") });
  });

  afterAll(async () => {
    await pool.end();
  });

  beforeEach(async () => {
    await seedPlanToDatabase(plan, testUrl!);
    await startRun(db, { realNow: T0, timeScale: 2880 });
    const tick = await runTick(db, { realNow: T0 });
    expect(tick.status).toBe("ok");
    expect(tick.counts.emailsSent).toBe(43);
  });

  async function invoiceRow(invoiceNo: string) {
    const [row] = await db.select().from(invoices).where(eq(invoices.invoiceNo, invoiceNo));
    if (!row) throw new Error(`missing invoice ${invoiceNo}`);
    return row;
  }

  async function inboundFor(messageId: string) {
    const [row] = await db
      .select()
      .from(emailMessages)
      .where(and(eq(emailMessages.direction, "in"), eq(emailMessages.messageId, messageId)));
    return row;
  }

  async function activityCount() {
    const [row] = await db.select({ value: count() }).from(activityLog);
    return Number(row?.value ?? 0);
  }

  it("classifies reply #1 once, resolves the date in IST, logs reply_classified, and stays idempotent on duplicate delivery", async () => {
    const built = buildSampleReplyMessage(fixture(1), { invoices: plan.invoices });
    const inv101 = await invoiceRow("INV-101");
    const client = new ScriptedClient([completion(replyJson())]);
    const classifier = new DeepSeekClassifier({
      client,
      model: "deepseek-flash",
      confidenceThreshold: 0.6,
      maxTokens: 700,
      pricingClock: () => OFF_PEAK,
    });
    const activitiesBefore = await activityCount();

    const result = await ingestAndClassifyReply(db, built, { realNow: T0, classifier });
    expect(result).toMatchObject({
      status: "ingested",
      matchStatus: "matched",
      matchBasis: "thread",
    });
    expect(result.classification).toMatchObject({
      replyId: result.replyId,
      created: true,
    });
    expect(result.classification?.activityId).toBeTypeOf("number");
    expect(result.classification?.classification).toMatchObject({
      classification: "promise_to_pay",
      confidence: 0.93,
      targetInvoices: ["INV-101"],
      promisedDateRaw: "30th December",
      promisedDate: "2026-12-30",
      promisedDateApproximate: false,
      promisedDatePast: false,
      promisedAmountInr: null,
      paidClaimAmountInr: null,
      reasonText: "Will release payment by 30th December.",
      secondarySignals: [],
      needsReview: false,
      fallback: "none",
      model: "deepseek-flash",
    });
    expect(client.calls).toHaveLength(1);
    expect(await activityCount()).toBe(activitiesBefore + 3);

    const replyRow = await inboundFor(built.messageId!);
    expect(replyRow.matchStatus).toBe("matched");
    const [analysis] = await db
      .select()
      .from(replyAnalysis)
      .where(eq(replyAnalysis.replyId, replyRow.id));
    expect(analysis).toMatchObject({
      replyId: replyRow.id,
      classification: "promise_to_pay",
      promisedDateRaw: "30th December",
      promisedDate: "2026-12-30",
      promisedDateApproximate: false,
      promisedAmountInr: null,
      paidClaimedAmountInr: null,
      matchedInvoicesJson: ["INV-101"],
      reasonText: "Will release payment by 30th December.",
      secondarySignalsJson: [],
      needsReview: false,
    });
    expect(analysis.confidence).toBeCloseTo(0.93, 6);
    const meta = (analysis.modelRawJson as { _meta: Record<string, unknown> })._meta;
    expect(meta).toMatchObject({
      model: "deepseek-flash",
      fallback: "none",
      attempts: 1,
      resolvedDate: { date: "2026-12-30", approximate: false, isPast: false },
    });

    const [classifiedActivity] = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.id, result.classification!.activityId!));
    expect(classifiedActivity).toMatchObject({
      virtualTs: T0,
      invoiceId: inv101.id,
      actor: "agent",
      eventType: "reply_classified",
      reason: "Will release payment by 30th December.",
    });
    expect(classifiedActivity.summary).toContain("Reply classified as promise_to_pay");
    expect(classifiedActivity.summary).toContain("for INV-101");
    expect(classifiedActivity.metadataJson).toMatchObject({
      replyId: replyRow.id,
      classification: "promise_to_pay",
      targetInvoices: ["INV-101"],
      promisedDate: "2026-12-30",
      needsReview: false,
      fallback: "none",
    });

    // Phase 6 applies the promise: chasing -> promised, schedule created.
    const inv101After = await invoiceRow("INV-101");
    expect(inv101After.status).toBe("promised");
    expect(inv101After.attentionReason).toBeNull();
    const [inv101Schedule] = await db
      .select()
      .from(schema.promiseSchedule)
      .where(eq(schema.promiseSchedule.invoiceId, inv101.id));
    expect(inv101Schedule).toMatchObject({
      promisedDate: "2026-12-30",
      promisedAmountInr: inv101.amountInr,
      state: "active",
    });

    // Duplicate delivery must not call the model or add another activity row.
    const duplicate = await ingestAndClassifyReply(db, built, {
      realNow: new Date(T0.getTime() + 5_000),
      classifier,
    });
    expect(duplicate).toMatchObject({
      status: "duplicate",
      replyId: replyRow.id,
    });
    expect(duplicate.classification).toMatchObject({
      replyId: replyRow.id,
      created: false,
      activityId: null,
      outcome: null,
    });
    expect(duplicate.classification?.classification.classification).toBe("promise_to_pay");
    expect(client.calls).toHaveLength(1);
    expect(await activityCount()).toBe(activitiesBefore + 3);
    const [analysisCount] = await db.select({ value: count() }).from(replyAnalysis);
    expect(Number(analysisCount.value)).toBe(1);

    // Pending sweep sees nothing left to classify.
    const pending = await classifyPendingReplies(db, { classifier, realNow: T0 });
    expect(pending.processed).toBe(0);
    expect(client.calls).toHaveLength(1);
  });

  it("persists low-confidence fallback as other + needs review without resolving candidate invoices, then classifies pending replies", async () => {
    const unthreaded = buildSampleReplyMessage(fixture(11), {
      invoices: plan.invoices,
      includeThread: false,
    });
    const candidateInput = {
      ...unthreaded,
      subject: "Re: all three invoices",
      messageId: "<phase5-candidates-low@inbound.followup.test>",
      uid: 30_011,
    };
    const lowJson = replyJson({
      confidence: 0.32,
      target_invoices: ["INV-109", "INV-110", "INV-111"],
      promised_date_raw: "5th Jan",
    });
    const lowClient = new ScriptedClient([completion(lowJson), completion(lowJson)]);
    const lowClassifier = new DeepSeekClassifier({
      client: lowClient,
      model: "deepseek-flash",
      confidenceThreshold: 0.6,
      maxTokens: 700,
      pricingClock: () => OFF_PEAK,
    });

    const lowResult = await ingestAndClassifyReply(db, candidateInput, {
      realNow: T0,
      classifier: lowClassifier,
    });
    expect(lowResult).toMatchObject({
      status: "ingested",
      matchStatus: "needs_classifier",
      matchBasis: "sender_candidates",
    });
    expect(lowClient.calls).toHaveLength(2);
    expect(lowResult.classification?.created).toBe(true);
    expect(lowResult.classification?.classification).toMatchObject({
      classification: "other",
      confidence: 0.32,
      targetInvoices: [],
      needsReview: true,
      fallback: "low_confidence",
    });
    expect(lowResult.classification?.classification.reasonText).toContain(
      "Needs human review (low confidence 0.32)",
    );

    const candidateRow = await inboundFor(candidateInput.messageId);
    const [lowAnalysis] = await db
      .select()
      .from(replyAnalysis)
      .where(eq(replyAnalysis.replyId, candidateRow.id));
    expect(lowAnalysis).toMatchObject({
      classification: "other",
      matchedInvoicesJson: [],
      needsReview: true,
    });
    expect(lowAnalysis.confidence).toBeCloseTo(0.32, 6);
    // Candidate links are left untouched for a human / later resolution.
    const candidateLinks = await db
      .select({ role: replyMatches.role })
      .from(replyMatches)
      .where(eq(replyMatches.replyId, candidateRow.id))
      .orderBy(asc(replyMatches.id));
    expect(candidateLinks.map((link) => link.role)).toEqual([
      "candidate",
      "candidate",
      "candidate",
    ]);
    const [lowActivity] = await db
      .select()
      .from(activityLog)
      .where(
        and(
          eq(activityLog.invoiceId, (await invoiceRow("INV-109")).id),
          eq(activityLog.eventType, "reply_classified"),
        ),
      )
      .orderBy(desc(activityLog.id))
      .limit(1);
    expect(lowActivity.summary).toContain("needs human review");
    expect(lowActivity.reason).toContain("Needs human review");
    expect(lowActivity.metadataJson).toMatchObject({
      needsReview: true,
      fallback: "low_confidence",
      targetInvoices: [],
    });

    // Phase 4 ingest-only path leaves no analysis; a bounded pending sweep
    // classifies it successfully with a confident second model response.
    const built2 = buildSampleReplyMessage(fixture(2), { invoices: plan.invoices });
    const ingested = await ingestInboundMessage(db, built2, { realNow: T0 });
    expect(ingested.status).toBe("ingested");
    expect(await getReplyClassification(db, ingested.replyId!)).toBeNull();

    const goodClient = new ScriptedClient([
      completion(
        replyJson({
          classification: "promise_to_pay",
          confidence: 0.86,
          target_invoices: ["INV-102"],
          promised_date_raw: null,
          reason_text: "Will clear INV-102 along with the other invoice; no date given.",
          secondary_signals: [],
          quoted_evidence: "Will clear this along with the other one.",
        }),
      ),
    ]);
    const goodClassifier = new DeepSeekClassifier({
      client: goodClient,
      model: "deepseek-flash",
      confidenceThreshold: 0.6,
      maxTokens: 700,
      pricingClock: () => OFF_PEAK,
    });
    const pending = await classifyPendingReplies(db, {
      classifier: goodClassifier,
      realNow: T0,
      limit: 10,
    });
    expect(pending).toMatchObject({ processed: 1, classified: 1, failed: 0 });
    expect(pending.replyIds).toEqual([ingested.replyId]);
    expect(pending.classifications[0].classification).toMatchObject({
      classification: "promise_to_pay",
      confidence: 0.86,
      targetInvoices: ["INV-102"],
      promisedDateRaw: null,
      promisedDate: null,
      needsReview: false,
    });
    expect(goodClient.calls).toHaveLength(1);

    const stored = await getReplyClassification(db, ingested.replyId!);
    expect(stored).toMatchObject({
      classification: "promise_to_pay",
      promisedDateRaw: null,
      promisedDate: null,
      targetInvoices: ["INV-102"],
      needsReview: false,
      fallback: "none",
    });
    const [analysis2] = await db
      .select()
      .from(replyAnalysis)
      .where(eq(replyAnalysis.replyId, ingested.replyId!));
    expect(analysis2.promisedDate).toBeNull();
    expect(analysis2.matchedInvoicesJson).toEqual(["INV-102"]);

    const pendingAgain = await classifyPendingReplies(db, {
      classifier: goodClassifier,
      realNow: T0,
      limit: 10,
    });
    expect(pendingAgain.processed).toBe(0);
    expect(goodClient.calls).toHaveLength(1);
  });
});
