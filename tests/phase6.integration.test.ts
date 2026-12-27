import { readFileSync } from "node:fs";
import path from "node:path";

import { asc, count, eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import * as schema from "../db/schema";
import {
  activityLog,
  invoices,
  promiseSchedule,
  replyAnalysis,
} from "../db/schema";
import { seedPlanToDatabase } from "../db/seed";
import {
  EVAL_RECEIVED_AT,
  ingestAndClassifyReply,
  resolvePromisedDate,
  type ClassificationResult,
  type ClassifyReplyInput,
  type ModelClassificationOutput,
  type ReplyClassifier,
} from "../lib/classify";
import type { InvoiceStatus, ReplyClassification } from "../lib/domain";
import { SchedulerError } from "../lib/errors";
import { loadSeedPlanFromFixtures } from "../lib/fixtures";
import { buildSampleReplyMessage, parseSampleReplies } from "../lib/inbound";
import { promisedDateAlertAt } from "../lib/outcomes";
import { fastForwardTo, startRun } from "../lib/scheduler/run";
import { runTick } from "../lib/scheduler/tick";
import {
  getLatestReplyForInvoice,
  listAttentionItems,
  performWorkspaceAction,
  WORKSPACE_ACTIONS,
  type WorkspaceActionType,
} from "../lib/workspace";

const testUrl = process.env.TEST_DATABASE_URL;
const describeDb = testUrl ? describe : describe.skip;

const root = process.cwd();
const T0 = new Date(EVAL_RECEIVED_AT); // 2026-12-25 09:00 IST
const plan = loadSeedPlanFromFixtures(root, { testInbox: "agent@verify.test" });
const fixtures = parseSampleReplies(
  readFileSync(path.join(root, "data", "sample_replies.md"), "utf8"),
);

interface ExpectedReply {
  number: number;
  customer: string;
  classification: ReplyClassification;
  target_invoices: string[];
  promised_date_raw: string | null;
  promised_date: string | null;
  promised_date_approximate: boolean;
  promised_date_past: boolean;
  promised_amount_inr: number | null;
  paid_claim_amount_inr: number | null;
  secondary_signals: string[];
  note: string;
}

const expectedReplies: ExpectedReply[] = JSON.parse(
  readFileSync(path.join(root, "tests", "replies.expected.json"), "utf8"),
);
const expectedByNumber = new Map(expectedReplies.map((item) => [item.number, item]));
const fixtureByBody = new Map(fixtures.map((fixture) => [fixture.body.trim(), fixture]));
const expectedByBody = new Map(
  fixtures.map((fixture) => [
    fixture.body.trim(),
    expectedByNumber.get(fixture.number)!,
  ]),
);

/**
 * Deterministic offline stand-in for the DeepSeek classifier: returns the
 * hand-labelled Phase 5 result for each sample reply, so Phase 6 tests spend
 * no API budget while exercising the real persistence/outcome pipeline.
 */
class FixtureReplyClassifier implements ReplyClassifier {
  readonly model = "fixture-classifier";
  readonly calls: string[] = [];

  async classify(input: ClassifyReplyInput): Promise<ClassificationResult> {
    const fixture = fixtureByBody.get(input.body.trim());
    const expected = expectedByBody.get(input.body.trim());
    if (!fixture || !expected) {
      throw new Error(`No fixture expectation for reply body: ${input.body.slice(0, 60)}`);
    }
    this.calls.push(`sample-${fixture.number}`);
    const receivedAt =
      input.receivedAt instanceof Date ? input.receivedAt : new Date(input.receivedAt);
    const resolved = expected.promised_date_raw
      ? resolvePromisedDate(expected.promised_date_raw, receivedAt)
      : null;
    const rawOutput: ModelClassificationOutput = {
      classification: expected.classification,
      confidence: 0.95,
      target_invoices: [...expected.target_invoices],
      promised_date_raw: expected.promised_date_raw,
      promised_amount_inr: expected.promised_amount_inr,
      paid_claim_amount_inr: expected.paid_claim_amount_inr,
      reason_text: expected.note,
      secondary_signals: [...expected.secondary_signals],
      quoted_evidence: input.body.slice(0, 240),
    };
    return {
      classification: expected.classification,
      confidence: 0.95,
      targetInvoices: [...expected.target_invoices],
      promisedDateRaw: expected.promised_date_raw,
      promisedDate: expected.promised_date,
      promisedDateApproximate: expected.promised_date_approximate,
      promisedDatePast: expected.promised_date_past,
      promisedAmountInr: expected.promised_amount_inr,
      paidClaimAmountInr: expected.paid_claim_amount_inr,
      reasonText: expected.note,
      secondarySignals: [...expected.secondary_signals],
      quotedEvidence: input.body.slice(0, 240),
      model: this.model,
      rawOutput,
      rawContent: JSON.stringify(rawOutput),
      fallback: "none",
      needsReview: false,
      attempts: 1,
      usage: {
        model: this.model,
        promptTokens: 100,
        completionTokens: 30,
        totalTokens: 130,
        promptCacheHitTokens: 0,
        promptCacheMissTokens: 100,
        calls: 1,
        costUsd: 0,
      },
      errors: [],
      resolvedPromisedDate: resolved,
    };
  }
}

/** Replay a chosen subset (or all) of the sample replies in sample order. */
async function replayFixtures(
  db: NodePgDatabase<typeof schema>,
  numbers?: readonly number[],
): Promise<{ classifier: FixtureReplyClassifier; replyIds: number[] }> {
  const classifier = new FixtureReplyClassifier();
  const replyIds: number[] = [];
  for (const fixture of fixtures) {
    if (numbers && !numbers.includes(fixture.number)) continue;
    const built = buildSampleReplyMessage(fixture, { invoices: plan.invoices });
    const result = await ingestAndClassifyReply(db, built, {
      realNow: T0,
      receivedAt: T0,
      classifier,
    });
    expect(result.status, `sample #${fixture.number}`).toBe("ingested");
    expect(result.classification?.created, `sample #${fixture.number}`).toBe(true);
    replyIds.push(result.replyId!);
  }
  return { classifier, replyIds };
}

describeDb("Phase 6 reply outcomes, latest-reply-wins replay and workspace actions", () => {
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

  async function activityCount() {
    const [row] = await db.select({ value: count() }).from(activityLog);
    return Number(row?.value ?? 0);
  }

  it(
    "replays all 41 sample replies to the expected statuses for all 43 invoices, schedules promises, and shows latest replies in the workspace",
    async () => {
      // Expected final state after applying all 41 sample replies in order.
      const expectedStatus = new Map<string, InvoiceStatus>();
      const expectedAttention = new Map<string, string | null>();
      for (const invoice of plan.invoices) {
        expectedStatus.set(invoice.invoiceNo, "chasing");
        expectedAttention.set(invoice.invoiceNo, null);
      }
      for (const expected of expectedReplies) {
        for (const invoiceNo of expected.target_invoices) {
          if (expected.classification === "promise_to_pay") {
            expectedStatus.set(invoiceNo, "promised");
            expectedAttention.set(
              invoiceNo,
              expected.promised_date_past ? "promise_date_passed" : null,
            );
          } else if (expected.classification === "dispute") {
            expectedStatus.set(invoiceNo, "disputed");
            expectedAttention.set(invoiceNo, "dispute");
          } else if (expected.classification === "paid") {
            expectedStatus.set(invoiceNo, "waiting_confirmation");
            expectedAttention.set(invoiceNo, "says_paid");
          }
          // "other" leaves the previous state/attention untouched.
        }
      }

      const beforeReplayActivities = await activityCount();
      const { classifier } = await replayFixtures(db);
      expect(classifier.calls).toHaveLength(41);

      const allInvoices = await db.select().from(invoices).orderBy(asc(invoices.id));
      expect(allInvoices).toHaveLength(43);
      for (const invoice of allInvoices) {
        expect(invoice.status, `${invoice.invoiceNo} status`).toBe(
          expectedStatus.get(invoice.invoiceNo),
        );
        expect(invoice.attentionReason, `${invoice.invoiceNo} attention`).toBe(
          expectedAttention.get(invoice.invoiceNo) ?? null,
        );
        if (invoice.attentionReason) {
          expect(invoice.attachedAt?.toISOString()).toBe(T0.toISOString());
        } else {
          expect(invoice.attachedAt).toBeNull();
        }
      }

      const countsByStatus = new Map<string, number>();
      for (const invoice of allInvoices) {
        countsByStatus.set(invoice.status, (countsByStatus.get(invoice.status) ?? 0) + 1);
      }
      expect(Object.fromEntries(countsByStatus)).toEqual({
        promised: 19,
        disputed: 7,
        waiting_confirmation: 7,
        chasing: 10,
      });

      // One reply_received + reply_classified per reply, plus each outcome's
      // status_changed and, for workspace handovers, handed_over.
      const newActivities = (await activityCount()) - beforeReplayActivities;
      expect(newActivities).toBeGreaterThan(41 * 2);

      // Promise schedules: one per promised invoice; #36 (24 Dec) is already
      // alerted; #2/#26 have no date and schedule the +3 day chase-for-date.
      const schedules = await db.select().from(promiseSchedule).orderBy(asc(promiseSchedule.id));
      expect(schedules).toHaveLength(19);
      expect(schedules.filter((schedule) => schedule.state === "active")).toHaveLength(18);
      expect(schedules.filter((schedule) => schedule.state === "alerted")).toHaveLength(1);
      expect(schedules.every((schedule) => schedule.state !== "met")).toBe(true);

      const inv102 = await invoiceRow("INV-102");
      const inv102Schedule = schedules.find((schedule) => schedule.invoiceId === inv102.id)!;
      expect(inv102Schedule.promisedDate).toBeNull();
      expect(inv102Schedule.promisedAmountInr).toBe(inv102.amountInr);
      expect(inv102Schedule.alertAt.toISOString()).toBe(
        new Date(T0.getTime() + 3 * 86_400_000).toISOString(),
      );

      const inv138 = await invoiceRow("INV-138");
      expect(inv138.status).toBe("promised");
      expect(inv138.attentionReason).toBe("promise_date_passed");
      const inv138Schedule = schedules.find((schedule) => schedule.invoiceId === inv138.id)!;
      expect(inv138Schedule.state).toBe("alerted");
      expect(inv138Schedule.promisedDate).toBe("2026-12-24");

      const inv107 = await invoiceRow("INV-107");
      const inv107Schedule = schedules.find((schedule) => schedule.invoiceId === inv107.id)!;
      expect(inv107Schedule).toMatchObject({
        promisedDate: "2027-01-01",
        promisedAmountInr: 20000,
        state: "active",
      });

      const inv121 = await invoiceRow("INV-121");
      const inv121Schedule = schedules.find((schedule) => schedule.invoiceId === inv121.id)!;
      expect(inv121Schedule.promisedDate).toBe("2026-12-31");
      expect(inv121Schedule.promisedAmountInr).toBe(inv121.amountInr);

      // Multi-invoice promise #11 schedules all three invoices.
      for (const invoiceNo of ["INV-109", "INV-110", "INV-111"]) {
        const row = await invoiceRow(invoiceNo);
        const schedule = schedules.find((item) => item.invoiceId === row.id)!;
        expect(schedule.promisedDate).toBe("2027-01-05");
        expect(schedule.promisedAmountInr).toBe(row.amountInr);
      }

      // Multi-invoice partial/unallocated promise #32 applies to all three.
      for (const invoiceNo of ["INV-132", "INV-133", "INV-134"]) {
        const row = await invoiceRow(invoiceNo);
        expect(row.status).toBe("promised");
        expect(row.attentionReason).toBeNull();
        const schedule = schedules.find((item) => item.invoiceId === row.id)!;
        expect(schedule.promisedDate).toBe("2027-01-31");
        expect(schedule.promisedAmountInr).toBe(row.amountInr);
      }

      // Workspace queue: 15 items (7 says-paid, 7 disputes, 1 passed promise).
      const items = await listAttentionItems(db);
      expect(items).toHaveLength(15);
      const reasonCounts = new Map<string, number>();
      for (const item of items) {
        reasonCounts.set(item.attentionReason, (reasonCounts.get(item.attentionReason) ?? 0) + 1);
      }
      expect(Object.fromEntries(reasonCounts)).toEqual({
        says_paid: 7,
        dispute: 7,
        promise_date_passed: 1,
      });
      expect(items.find((item) => item.attentionReason === "promise_date_passed")?.invoiceNo).toBe(
        "INV-138",
      );

      // Latest reply wins on INV-103: #4 paid replaces #3 dispute in the queue.
      const inv103 = await invoiceRow("INV-103");
      const inv103Item = items.find((item) => item.invoiceId === inv103.id)!;
      expect(inv103Item.latestReply).toMatchObject({
        classification: "paid",
        reasonText: "Latest reply supersedes #3 dispute.",
        body: fixtures.find((fixture) => fixture.number === 4)!.body,
      });
      expect(inv103Item.latestReply?.body).not.toBe(
        fixtures.find((fixture) => fixture.number === 3)!.body,
      );
      expect(inv103Item.promise).toBeNull();

      // Replies after an `other` sequence keep the latest customer text (#10).
      const inv108 = await invoiceRow("INV-108");
      expect(inv108.status).toBe("chasing");
      const inv108Latest = await getLatestReplyForInvoice(db, inv108.id);
      expect(inv108Latest).toMatchObject({
        classification: "other",
        body: fixtures.find((fixture) => fixture.number === 10)!.body,
      });

      // #19 paid TDS shortfall: claimed amount stored and agent summary shown.
      const inv119 = await invoiceRow("INV-119");
      const inv119Item = items.find((item) => item.invoiceId === inv119.id)!;
      expect(inv119Item.latestReply).toMatchObject({
        classification: "paid",
        paidClaimAmountInr: 40670,
        reasonText: expect.stringContaining("TDS"),
      });

      // Duplicate delivery after replay changes nothing and does not reapply.
      const beforeDuplicate = await activityCount();
      const built1 = buildSampleReplyMessage(fixtures[0], { invoices: plan.invoices });
      const duplicate = await ingestAndClassifyReply(db, built1, {
        realNow: T0,
        receivedAt: T0,
        classifier,
      });
      expect(duplicate).toMatchObject({ status: "duplicate", replyId: expect.any(Number) });
      expect(duplicate.classification).toMatchObject({
        created: false,
        outcome: null,
      });
      expect(await activityCount()).toBe(beforeDuplicate);
      expect((await invoiceRow("INV-101")).status).toBe("promised");
    },
    600_000,
  );

  it(
    "workspace actions: confirm/not-received, resolve/close dispute, resume/close promise and no-reply all update state and log human_action",
    async () => {
      // Reply fixtures that put invoices into workspace states.
      await replayFixtures(db, [5, 7, 13, 28, 36, 1]); // INV-104 paid, INV-106 dispute, INV-113 dispute, INV-128 paid, INV-138 past promise, INV-101 future promise
      // Create no_reply items via the valid workspace shape (scheduler silence
      // path is covered by the scheduler integration suite).
      await db
        .update(invoices)
        .set({ status: "chasing", attentionReason: "no_reply", attachedAt: T0 })
        .where(eq(invoices.invoiceNo, "INV-105"));
      await db
        .update(invoices)
        .set({ status: "chasing", attentionReason: "no_reply", attachedAt: T0 })
        .where(eq(invoices.invoiceNo, "INV-108"));

      const inv104 = await invoiceRow("INV-104");
      const inv106 = await invoiceRow("INV-106");
      const inv113 = await invoiceRow("INV-113");
      const inv128 = await invoiceRow("INV-128");
      const inv138 = await invoiceRow("INV-138");
      const inv101 = await invoiceRow("INV-101");
      const inv105 = await invoiceRow("INV-105");
      const inv108 = await invoiceRow("INV-108");

      // 1. says_paid -> confirm
      const confirmed = await performWorkspaceAction(
        db,
        { invoiceId: inv104.id, action: "confirm_says_paid", user: "Asha" },
        { realNow: T0 },
      );
      expect(confirmed).toMatchObject({
        action: "confirm_says_paid",
        fromStatus: "waiting_confirmation",
        toStatus: "paid",
        toAttentionReason: null,
        attachedAt: null,
        resumeRequestedAt: null,
        summary: "Payment confirmed by Asha",
      });
      expect(await invoiceRow("INV-104")).toMatchObject({
        status: "paid",
        attentionReason: null,
        attachedAt: null,
        resumeRequestedAt: null,
      });

      // 2. says_paid -> not received: attention cleared, resume queued now.
      const notReceived = await performWorkspaceAction(
        db,
        { invoiceId: inv128.id, action: "not_received_says_paid", user: "Asha" },
        { realNow: T0 },
      );
      expect(notReceived).toMatchObject({
        fromStatus: "waiting_confirmation",
        toStatus: "chasing",
        toAttentionReason: null,
        attachedAt: null,
      });
      expect(notReceived.resumeRequestedAt).toBe(T0.toISOString());

      // Confirm cannot run on an invoice no longer in says_paid.
      await expect(
        performWorkspaceAction(
          db,
          { invoiceId: inv104.id, action: "confirm_says_paid" },
          { realNow: T0 },
        ),
      ).rejects.toMatchObject({ code: "INVALID_WORKSPACE_ACTION", status: 409 });

      // 3. dispute -> resolved queues chasing
      expect(inv106.status).toBe("disputed");
      expect(inv106.attentionReason).toBe("dispute");
      const resolved = await performWorkspaceAction(
        db,
        { invoiceId: inv106.id, action: "resolve_dispute", user: "Ravi", note: "PO corrected" },
        { realNow: T0 },
      );
      expect(resolved).toMatchObject({
        fromStatus: "disputed",
        toStatus: "chasing",
        toAttentionReason: null,
        resumeRequestedAt: T0.toISOString(),
        reason: "PO corrected",
      });

      // 4. dispute -> close requires a note, then closes with closed_note
      await expect(
        performWorkspaceAction(
          db,
          { invoiceId: inv113.id, action: "close_dispute", note: "   " },
          { realNow: T0 },
        ),
      ).rejects.toMatchObject({ code: "NOTE_REQUIRED", status: 400 });
      expect((await invoiceRow("INV-113")).status).toBe("disputed");
      const closedDispute = await performWorkspaceAction(
        db,
        {
          invoiceId: inv113.id,
          action: "close_dispute",
          note: "Credit note CN-44 accepted; balance written off",
          user: "Ravi",
        },
        { realNow: T0 },
      );
      expect(closedDispute).toMatchObject({
        toStatus: "closed",
        toAttentionReason: null,
        closedNote: "Credit note CN-44 accepted; balance written off",
        reason: "Credit note CN-44 accepted; balance written off",
      });
      expect(await invoiceRow("INV-113")).toMatchObject({
        status: "closed",
        attentionReason: null,
        attachedAt: null,
        closedNote: "Credit note CN-44 accepted; balance written off",
      });

      // 5. promise_date_passed (immediate #36) -> resume
      expect(inv138.attentionReason).toBe("promise_date_passed");
      const resumedPromise = await performWorkspaceAction(
        db,
        { invoiceId: inv138.id, action: "resume_promise_date_passed", user: "Ravi" },
        { realNow: T0 },
      );
      expect(resumedPromise).toMatchObject({
        fromStatus: "promised",
        toStatus: "chasing",
        toAttentionReason: null,
        resumeRequestedAt: T0.toISOString(),
      });

      // 7. no_reply -> resume (INV-105) and close with note (INV-108)
      const resumedNoReply = await performWorkspaceAction(
        db,
        { invoiceId: inv105.id, action: "resume_no_reply", user: "Ravi" },
        { realNow: T0 },
      );
      expect(resumedNoReply).toMatchObject({
        fromStatus: "chasing",
        toStatus: "chasing",
        toAttentionReason: null,
        resumeRequestedAt: T0.toISOString(),
      });
      await expect(
        performWorkspaceAction(
          db,
          { invoiceId: inv108.id, action: "close_no_reply", note: "" },
          { realNow: T0 },
        ),
      ).rejects.toMatchObject({ code: "NOTE_REQUIRED", status: 400 });
      const closedNoReply = await performWorkspaceAction(
        db,
        {
          invoiceId: inv108.id,
          action: "close_no_reply",
          note: "Customer unreachable after 3 attempts",
          user: "Ravi",
        },
        { realNow: T0 },
      );
      expect(closedNoReply).toMatchObject({
        toStatus: "closed",
        closedNote: "Customer unreachable after 3 attempts",
        reason: "Customer unreachable after 3 attempts",
      });

      // Next tick sends the next unsent playbook step immediately for every
      // resumed invoice (day-0 step 1 was already sent in beforeEach).
      const resumeTick = await runTick(db, { realNow: T0 });
      expect(resumeTick.status).toBe("ok");
      const resumedNumbers = resumeTick.emailsSent.map((sent) => sent.invoiceNo).sort();
      expect(resumedNumbers).toEqual([
        "INV-105",
        "INV-106",
        "INV-128",
        "INV-138",
      ]);
      expect(resumeTick.emailsSent.every((sent) => sent.step === 2)).toBe(true);
      for (const invoiceNo of resumedNumbers) {
        expect(await invoiceRow(invoiceNo)).toMatchObject({
          status: "chasing",
          attentionReason: null,
          attachedAt: null,
          resumeRequestedAt: null,
        });
      }

      // 6. promise_date_passed via scheduler (#1 30 Dec) -> close with note
      expect((await invoiceRow("INV-101")).status).toBe("promised");
      const target = promisedDateAlertAt("2026-12-30");
      await fastForwardTo(db, target, { realNow: T0 });
      const dueTick = await runTick(db, { realNow: T0 });
      expect(dueTick.virtualNow).toBe(target.toISOString());
      expect(dueTick.promisesFlagged.map((item) => item.invoiceNo)).toContain("INV-101");
      const inv101Due = await invoiceRow("INV-101");
      expect(inv101Due).toMatchObject({
        status: "promised",
        attentionReason: "promise_date_passed",
      });
      const closedPromise = await performWorkspaceAction(
        db,
        {
          invoiceId: inv101.id,
          action: "close_promise_date_passed",
          note: "Customer promised twice and stopped responding",
          user: "Asha",
        },
        { realNow: T0 },
      );
      expect(closedPromise).toMatchObject({
        fromStatus: "promised",
        toStatus: "closed",
        toAttentionReason: null,
        closedNote: "Customer promised twice and stopped responding",
        virtualNow: target.toISOString(),
      });

      // All eight actions (one per workspace action type) were logged as
      // human_action by actor=human, with reasons and metadata.
      const humanActions = await db
        .select()
        .from(activityLog)
        .where(eq(activityLog.eventType, "human_action"))
        .orderBy(asc(activityLog.id));
      const actionLogs = humanActions.filter((row) =>
        (WORKSPACE_ACTIONS as readonly string[]).includes(
          String(row.metadataJson && (row.metadataJson as Record<string, unknown>).action),
        ),
      );
      expect(actionLogs).toHaveLength(8);
      expect(actionLogs.every((row) => row.actor === "human")).toBe(true);
      const loggedActions = new Set(
        actionLogs.map((row) => String((row.metadataJson as Record<string, unknown>).action)),
      );
      for (const action of WORKSPACE_ACTIONS) {
        expect(loggedActions.has(action)).toBe(true);
      }
      expect(actionLogs.every((row) => typeof row.reason === "string" && row.reason.length > 0)).toBe(
        true,
      );
      const confirmLog = actionLogs.find(
        (row) => (row.metadataJson as Record<string, unknown>).action === "confirm_says_paid",
      )!;
      expect(confirmLog).toMatchObject({
        actor: "human",
        invoiceId: inv104.id,
        summary: "Payment confirmed by Asha",
      });

      // Validation errors: bad action, missing invoice id, unknown invoice.
      await expect(
        performWorkspaceAction(
          db,
          { invoiceId: inv104.id, action: "bogus" as WorkspaceActionType },
          { realNow: T0 },
        ),
      ).rejects.toBeInstanceOf(SchedulerError);
      await expect(
        performWorkspaceAction(
          db,
          { invoiceId: 999_999, action: "confirm_says_paid" },
          { realNow: T0 },
        ),
      ).rejects.toMatchObject({ code: "INVOICE_NOT_FOUND", status: 404 });

      // Six fixture classifications were replayed.
      const [analysisCount] = await db.select({ value: count() }).from(replyAnalysis);
      expect(Number(analysisCount.value)).toBe(6);
    },
    120_000,
  );
});
