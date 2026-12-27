import { readFileSync } from "node:fs";
import path from "node:path";

import { eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import * as schema from "../db/schema";
import { invoices } from "../db/schema";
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
import type { ReplyClassification } from "../lib/domain";
import { loadSeedPlanFromFixtures } from "../lib/fixtures";
import { buildSampleReplyMessage, parseSampleReplies } from "../lib/inbound";
import { startRun } from "../lib/scheduler/run";
import { runTick } from "../lib/scheduler/tick";
import { performWorkspaceAction } from "../lib/workspace/actions";
import { getWorkspaceDashboard } from "../lib/workspace/dashboard";

const testUrl = process.env.TEST_DATABASE_URL;
const describeDb = testUrl ? describe : describe.skip;

const root = process.cwd();
const T0 = new Date(EVAL_RECEIVED_AT); // 2026-12-25 09:00 IST
const plan = loadSeedPlanFromFixtures(root, { testInbox: "agent@verify.test" });
const fixtures = parseSampleReplies(
  readFileSync(path.join(root, "data", "sample_replies.md"), "utf8"),
);

interface ReplySpec {
  classification: ReplyClassification;
  targetInvoices: string[];
  promisedDateRaw: string | null;
  promisedDate: string | null;
  promisedAmountInr: number | null;
  paidClaimAmountInr: number | null;
  reasonText: string;
  secondarySignals: string[];
}

const specsByFixtureNumber = new Map<number, ReplySpec>([
  [
    1,
    {
      classification: "promise_to_pay",
      targetInvoices: ["INV-101"],
      promisedDateRaw: "30th December",
      promisedDate: "2026-12-30",
      promisedAmountInr: null,
      paidClaimAmountInr: null,
      reasonText: "Promises full payment by 30 December.",
      secondarySignals: [],
    },
  ],
  [
    5,
    {
      classification: "paid",
      targetInvoices: ["INV-104"],
      promisedDateRaw: null,
      promisedDate: null,
      promisedAmountInr: null,
      paidClaimAmountInr: null,
      reasonText: "Payment done via NEFT; UTR: HDFCN52026122104471.",
      secondarySignals: ["payment_reference"],
    },
  ],
  [
    7,
    {
      classification: "dispute",
      targetInvoices: ["INV-106"],
      promisedDateRaw: null,
      promisedDate: null,
      promisedAmountInr: null,
      paidClaimAmountInr: null,
      reasonText: "Rate mismatch on INV-106 versus the PO; revised invoice requested.",
      secondarySignals: [],
    },
  ],
]);

const specByBody = new Map(
  fixtures
    .filter((fixture) => specsByFixtureNumber.has(fixture.number))
    .map((fixture) => [fixture.body.trim(), specsByFixtureNumber.get(fixture.number)!]),
);

class WorkspaceFixtureClassifier implements ReplyClassifier {
  readonly model = "workspace-fixture-classifier";

  async classify(input: ClassifyReplyInput): Promise<ClassificationResult> {
    const spec = specByBody.get(input.body.trim());
    if (!spec) throw new Error("Unexpected fixture body in workspace dashboard test");
    const receivedAt =
      input.receivedAt instanceof Date ? input.receivedAt : new Date(input.receivedAt);
    const rawOutput: ModelClassificationOutput = {
      classification: spec.classification,
      confidence: 0.94,
      target_invoices: [...spec.targetInvoices],
      promised_date_raw: spec.promisedDateRaw,
      promised_amount_inr: spec.promisedAmountInr,
      paid_claim_amount_inr: spec.paidClaimAmountInr,
      reason_text: spec.reasonText,
      secondary_signals: [...spec.secondarySignals],
      quoted_evidence: input.body.slice(0, 180),
    };
    return {
      classification: spec.classification,
      confidence: 0.94,
      targetInvoices: [...spec.targetInvoices],
      promisedDateRaw: spec.promisedDateRaw,
      promisedDate: spec.promisedDate,
      promisedDateApproximate: false,
      promisedDatePast:
        spec.promisedDate !== null && spec.promisedDate < receivedAt.toISOString().slice(0, 10),
      promisedAmountInr: spec.promisedAmountInr,
      paidClaimAmountInr: spec.paidClaimAmountInr,
      reasonText: spec.reasonText,
      secondarySignals: [...spec.secondarySignals],
      quotedEvidence: input.body.slice(0, 180),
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
      resolvedPromisedDate: spec.promisedDateRaw
        ? resolvePromisedDate(spec.promisedDateRaw, receivedAt)
        : null,
    };
  }
}

describeDb("Phase 7 workspace dashboard data + server-action mutation flow", () => {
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
    expect(tick.counts.emailsSent).toBe(43);
  });

  it(
    "aggregates the three views and refreshes immediately after a workspace action",
    async () => {
      const classifier = new WorkspaceFixtureClassifier();
      for (const number of [1, 5, 7]) {
        const fixture = fixtures.find((item) => item.number === number)!;
        const built = buildSampleReplyMessage(fixture, { invoices: plan.invoices });
        const ingested = await ingestAndClassifyReply(db, built, {
          realNow: T0,
          receivedAt: T0,
          classifier,
        });
        expect(ingested.classification?.created).toBe(true);
      }

      let dashboard = await getWorkspaceDashboard(db, { realNow: T0 });

      expect(dashboard.invoiceCount).toBe(43);
      expect(dashboard.customerCount).toBe(20);
      expect(dashboard.activeRun).toMatchObject({
        id: expect.any(Number),
        timeScale: 2880,
        virtualNow: T0.toISOString(),
      });
      expect(dashboard.now).toBe(T0.toISOString());

      // Exactly two handover items: INV-104 says_paid and INV-106 dispute.
      expect(dashboard.attentionCount).toBe(2);
      expect(dashboard.attentionItems.map((item) => item.invoiceNo)).toEqual([
        "INV-104",
        "INV-106",
      ]);
      const paidItem = dashboard.attentionItems.find(
        (item) => item.invoiceNo === "INV-104",
      )!;
      expect(paidItem).toMatchObject({
        customerName: "Patel Packaging",
        attentionReason: "says_paid",
        amountInr: expect.any(Number),
        promise: null,
      });
      expect(paidItem.latestReply).toMatchObject({
        classification: "paid",
        reasonText: "Payment done via NEFT; UTR: HDFCN52026122104471.",
        body: fixtures.find((item) => item.number === 5)!.body,
      });
      const disputeItem = dashboard.attentionItems.find(
        (item) => item.invoiceNo === "INV-106",
      )!;
      expect(disputeItem).toMatchObject({
        attentionReason: "dispute",
        customerName: "Deccan Agro Exports",
      });
      expect(disputeItem.latestReply?.reasonText).toContain("Rate mismatch");

      // All-invoices table rows: statuses, promises, next scheduled step,
      // last activity and searchable contact fields.
      expect(dashboard.invoices).toHaveLength(43);
      const byNo = new Map(
        dashboard.invoices.map((invoice) => [invoice.invoiceNo, invoice]),
      );
      expect(byNo.get("INV-101")).toMatchObject({
        status: "promised",
        attentionReason: null,
        promise: {
          promisedDate: "2026-12-30",
          promisedAmountInr: expect.any(Number),
          state: "active",
        },
      });
      expect(byNo.get("INV-101")?.nextStep).toMatchObject({
        kind: "promise_check",
        label: "Promise date check",
        dueAt: "2026-12-30T03:30:00.000Z",
        overdue: false,
      });
      expect(byNo.get("INV-101")?.lastActivity).toMatchObject({
        eventType: "status_changed",
        summary: expect.stringContaining("INV-101"),
      });

      // Chasing invoice still shows step 2 due at chase start + 3 days.
      expect(byNo.get("INV-102")).toMatchObject({
        status: "chasing",
        attentionReason: null,
        nextStep: {
          kind: "playbook_step",
          label: "Step 2 · Follow-up",
          step: 2,
          dueAt: new Date(T0.getTime() + 3 * 86_400_000).toISOString(),
          overdue: false,
        },
      });
      expect(byNo.get("INV-104")).toMatchObject({
        status: "waiting_confirmation",
        attentionReason: "says_paid",
        nextStep: null,
      });
      expect(byNo.get("INV-106")).toMatchObject({
        status: "disputed",
        attentionReason: "dispute",
        nextStep: null,
      });

      // Inbound replies view: newest first, with match + classification.
      expect(dashboard.inboundCounts).toEqual({
        total: 3,
        classified: 3,
        needsReview: 0,
        unmatched: 0,
        needsClassifier: 0,
      });
      expect(dashboard.inboundReplies.map((reply) => reply.subject)).toEqual([
        expect.stringContaining("INV-106"),
        expect.stringContaining("INV-104"),
        expect.stringContaining("INV-101"),
      ]);
      const paidReply = dashboard.inboundReplies.find((reply) =>
        reply.matches.some((match) => match.invoiceNo === "INV-104"),
      )!;
      expect(paidReply).toMatchObject({
        matchStatus: "matched",
        classification: {
          classification: "paid",
          reasonText: "Payment done via NEFT; UTR: HDFCN52026122104471.",
        },
        matches: [
          { invoiceNo: "INV-104", customerName: "Patel Packaging", role: "matched" },
        ],
      });

      // Activity is reverse-chronological and searchable by invoice/customer.
      expect(dashboard.activityCount).toBeGreaterThan(80);
      expect(dashboard.activity.length).toBe(dashboard.activityCount);
      expect(dashboard.activity[0].eventType).toBe("handed_over");
      expect(dashboard.activity[0]).toMatchObject({
        invoiceNo: "INV-106",
        customerName: "Deccan Agro Exports",
        reason: "Rate mismatch on INV-106 versus the PO; revised invoice requested.",
      });
      const inv106StatusChange = dashboard.activity.find(
        (entry) =>
          entry.invoiceNo === "INV-106" &&
          entry.eventType === "status_changed",
      );
      expect(inv106StatusChange?.summary).toContain("chasing");
      expect(inv106StatusChange?.summary).toContain("disputed");
      const ids = dashboard.activity.map((entry) => entry.id);
      expect(ids).toEqual([...ids].sort((a, b) => b - a));
      expect(
        dashboard.activity.some(
          (entry) =>
            entry.invoiceNo === "INV-104" &&
            entry.eventType === "handed_over" &&
            entry.reason.includes("UTR"),
        ),
      ).toBe(true);

      // Phase 6 workspace action: confirm says_paid -> immediate dashboard
      // change (attention queue empties one card, invoice becomes paid, new
      // human_action activity appears first).
      const inv104 = byNo.get("INV-104")!;
      const result = await performWorkspaceAction(
        db,
        { invoiceId: inv104.invoiceId, action: "confirm_says_paid", user: "Asha" },
        { realNow: T0 },
      );
      expect(result.toStatus).toBe("paid");

      dashboard = await getWorkspaceDashboard(db, { realNow: T0 });
      expect(dashboard.attentionCount).toBe(1);
      expect(dashboard.attentionItems.map((item) => item.invoiceNo)).toEqual([
        "INV-106",
      ]);
      const inv104After = dashboard.invoices.find(
        (invoice) => invoice.invoiceNo === "INV-104",
      )!;
      expect(inv104After).toMatchObject({
        status: "paid",
        attentionReason: null,
        nextStep: null,
        lastActivity: {
          actor: "human",
          eventType: "human_action",
          summary: "Payment confirmed by Asha",
        },
      });
      expect(dashboard.activity[0]).toMatchObject({
        actor: "human",
        eventType: "human_action",
        invoiceNo: "INV-104",
        customerName: "Patel Packaging",
        summary: "Payment confirmed by Asha",
        reason: expect.stringContaining("INV-104"),
      });

      // Resume dispute -> next unsent step due immediately (overdue true at
      // the current virtual instant), then tick sends step 2 and advances the
      // table to step 3 due day 7.
      const inv106 = byNo.get("INV-106")!;
      await performWorkspaceAction(
        db,
        { invoiceId: inv106.invoiceId, action: "resolve_dispute", user: "Asha" },
        { realNow: T0 },
      );
      dashboard = await getWorkspaceDashboard(db, { realNow: T0 });
      expect(
        dashboard.invoices.find((invoice) => invoice.invoiceNo === "INV-106")
          ?.nextStep,
      ).toEqual({
        kind: "playbook_step",
        label: "Step 2 · Follow-up",
        step: 2,
        dueAt: T0.toISOString(),
        overdue: true,
      });

      const tick = await runTick(db, { realNow: T0 });
      expect(tick.emailsSent.map((sent) => sent.invoiceNo)).toContain("INV-106");
      dashboard = await getWorkspaceDashboard(db, { realNow: T0 });
      expect(
        dashboard.invoices.find((invoice) => invoice.invoiceNo === "INV-106")
          ?.nextStep,
      ).toMatchObject({
        kind: "playbook_step",
        label: "Step 3 · Final notice",
        step: 3,
        dueAt: new Date(T0.getTime() + 7 * 86_400_000).toISOString(),
        overdue: false,
      });

      // Sanity check that the seeded invoice state persisted for INV-106.
      const [row] = await db
        .select({ status: invoices.status })
        .from(invoices)
        .where(eq(invoices.invoiceNo, "INV-106"));
      expect(row?.status).toBe("chasing");
    },
    180_000,
  );
});
