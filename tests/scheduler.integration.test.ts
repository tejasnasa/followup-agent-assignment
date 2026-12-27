import path from "node:path";

import { and, asc, count, eq, ne } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import * as schema from "../db/schema";
import {
  activityLog,
  emailMessages,
  invoices,
  playbookSteps,
  promiseSchedule,
  replyAnalysis,
  runs,
} from "../db/schema";
import { seedPlanToDatabase } from "../db/seed";
import { DAY_MS, HOUR_MS } from "../lib/clock";
import { SchedulerError } from "../lib/errors";
import { loadSeedPlanFromFixtures } from "../lib/fixtures";
import type { MailAdapter, OutboundEmail } from "../lib/mail";
import {
  FINAL_REISSUE_DELAY_MS,
  SILENCE_GRACE_MS,
  TICK_LOCK_KEY,
} from "../lib/scheduler/constants";
import {
  changeTimeScale,
  fastForwardBy,
  fastForwardTo,
  getActiveRun,
  resetRun,
  startRun,
} from "../lib/scheduler/run";
import { runTick } from "../lib/scheduler/tick";

/**
 * Destructive integration tests: they TRUNCATE the database in
 * TEST_DATABASE_URL. Skipped unless TEST_DATABASE_URL is set explicitly.
 */
const testUrl = process.env.TEST_DATABASE_URL;
const describeDb = testUrl ? describe : describe.skip;

const root = process.cwd();
const T0 = new Date("2026-12-26T00:00:00.000Z");
const at = (offsetMs: number) => new Date(T0.getTime() + offsetMs);
const atVirtual = (offsetMs: number, scale = 2880) =>
  new Date(T0.getTime() + offsetMs / scale);

describeDb("Phase 2 scheduler against a real Postgres database", () => {
  let pool: Pool;
  let db: NodePgDatabase<typeof schema>;
  const plan = loadSeedPlanFromFixtures(root, { testInbox: "agent@verify.test" });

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
  });

  async function totalEmails() {
    const [row] = await db.select({ value: count() }).from(emailMessages);
    return Number(row?.value ?? 0);
  }

  async function totalActivities() {
    const [row] = await db.select({ value: count() }).from(activityLog);
    return Number(row?.value ?? 0);
  }

  async function outboundFor(invoiceNo: string) {
    const rows = await db
      .select({
        id: emailMessages.id,
        stepNo: emailMessages.stepNo,
        messageId: emailMessages.messageId,
        inReplyTo: emailMessages.inReplyTo,
        references: emailMessages.references,
        fromAddr: emailMessages.fromAddr,
        toAddr: emailMessages.toAddr,
        subject: emailMessages.subject,
        body: emailMessages.body,
        sentAt: emailMessages.sentAt,
      })
      .from(emailMessages)
      .innerJoin(invoices, eq(emailMessages.invoiceId, invoices.id))
      .where(and(eq(invoices.invoiceNo, invoiceNo), eq(emailMessages.direction, "out")))
      .orderBy(asc(emailMessages.id));
    return rows;
  }

  it(
    "43-invoice run with no replies sends all 3 steps at virtual days 0/3/7 and flags no_reply after the 24h grace",
    async () => {
      const started = await startRun(db, { realNow: T0, timeScale: 2880 });
      expect(started.created).toBe(true);
      expect(started.invoicesStarted).toBe(43);
      expect(started.run.timeScale).toBe(2880);
      expect(started.virtualNow.toISOString()).toBe(T0.toISOString());

      const afterStart = await db.select().from(invoices).orderBy(asc(invoices.id));
      expect(afterStart).toHaveLength(43);
      expect(afterStart.every((i) => i.status === "chasing")).toBe(true);
      expect(afterStart.every((i) => i.chaseStartedAt?.getTime() === T0.getTime())).toBe(true);
      expect(afterStart.every((i) => i.attentionReason === null && i.attachedAt === null)).toBe(
        true,
      );
      expect(await totalActivities()).toBe(1 + 43); // run_started + 43 status_changed

      // Day 0 — 43 reminders.
      const day0 = await runTick(db, { realNow: T0 });
      expect(day0.status).toBe("ok");
      expect(day0.virtualNow).toBe(T0.toISOString());
      expect(day0.counts).toEqual({ emailsSent: 43, promisesFlagged: 0, silenceFlagged: 0 });
      expect(day0.emailsSent.every((e) => e.step === 1 && e.attempt === 1)).toBe(true);
      expect(await totalEmails()).toBe(43);

      // Same virtual instant again: idempotent, nothing new.
      const repeatDay0 = await runTick(db, { realNow: T0 });
      expect(repeatDay0.counts).toEqual({ emailsSent: 0, promisesFlagged: 0, silenceFlagged: 0 });
      expect(await totalEmails()).toBe(43);

      let firstThread = await outboundFor("INV-101");
      expect(firstThread).toHaveLength(1);
      expect(firstThread[0]).toMatchObject({
        stepNo: 1,
        messageId: "<inv-101.step-1@followup.agent>",
        inReplyTo: null,
        references: null,
        toAddr: "agent+sharma-traders@verify.test",
        subject: "Payment reminder: INV-101",
      });
      expect(firstThread[0].fromAddr.length).toBeGreaterThan(0);
      expect(firstThread[0].body).toContain("Dear Rakesh Sharma,");
      expect(firstThread[0].body).toContain("Rs 75,090");
      expect(firstThread[0].body).toContain("30 Nov 2026 (2026-11-30)");
      expect(firstThread[0].sentAt?.toISOString()).toBe(T0.toISOString());

      // Just before virtual day 3: still only reminders.
      const beforeDay3 = await runTick(db, { realNow: at(89_000) });
      expect(beforeDay3.counts.emailsSent).toBe(0);
      expect(await totalEmails()).toBe(43);

      // Virtual day 3 exactly (90 real seconds at 2880×): 43 follow-ups.
      const day3 = await runTick(db, { realNow: at(90_000) });
      expect(day3.virtualNow).toBe(at(3 * DAY_MS).toISOString());
      expect(day3.counts).toEqual({ emailsSent: 43, promisesFlagged: 0, silenceFlagged: 0 });
      expect(day3.emailsSent.every((e) => e.step === 2)).toBe(true);
      expect(await totalEmails()).toBe(86);

      firstThread = await outboundFor("INV-101");
      expect(firstThread.map((m) => m.stepNo)).toEqual([1, 2]);
      expect(firstThread[1]).toMatchObject({
        messageId: "<inv-101.step-2@followup.agent>",
        inReplyTo: "<inv-101.step-1@followup.agent>",
        references: "<inv-101.step-1@followup.agent>",
        subject: "Following up: INV-101",
      });
      expect(firstThread[1].sentAt?.toISOString()).toBe(at(3 * DAY_MS).toISOString());
      expect(firstThread[1].body).toContain("Rs 75,090");
      expect(firstThread[1].body).toContain("We have not yet received payment or a response.");

      // Day 7 minus one minute: no final notice yet.
      const beforeDay7 = await runTick(db, { realNow: at(209_000) });
      expect(beforeDay7.counts.emailsSent).toBe(0);
      expect(await totalEmails()).toBe(86);

      // Virtual day 7 exactly: 43 final notices, still not handed over.
      const day7 = await runTick(db, { realNow: at(210_000) });
      expect(day7.virtualNow).toBe(at(7 * DAY_MS).toISOString());
      expect(day7.counts).toEqual({ emailsSent: 43, promisesFlagged: 0, silenceFlagged: 0 });
      expect(day7.emailsSent.every((e) => e.step === 3)).toBe(true);
      expect(await totalEmails()).toBe(129);

      firstThread = await outboundFor("INV-101");
      expect(firstThread.map((m) => m.stepNo)).toEqual([1, 2, 3]);
      expect(firstThread[2]).toMatchObject({
        messageId: "<inv-101.step-3@followup.agent>",
        inReplyTo: "<inv-101.step-2@followup.agent>",
        references:
          "<inv-101.step-1@followup.agent> <inv-101.step-2@followup.agent>",
        subject: "Final notice: INV-101 overdue",
      });
      expect(firstThread[2].body).toContain("remains unpaid since 30 Nov 2026");

      const noAttentionYet = await db
        .select()
        .from(invoices)
        .where(eq(invoices.invoiceNo, "INV-101"));
      expect(noAttentionYet[0].attentionReason).toBeNull();

      // Just before the 24h grace ends (30 real seconds at 2880×): not flagged yet.
      const beforeGrace = await runTick(db, {
        realNow: at(210_000 + SILENCE_GRACE_MS / 2880 - 1),
      });
      expect(beforeGrace.counts.silenceFlagged).toBe(0);
      expect(beforeGrace.counts.emailsSent).toBe(0);

      // 24h after final notice (virtual day 8): all 43 handed over as no_reply.
      const day8 = await runTick(db, { realNow: at(240_000) });
      expect(day8.virtualNow).toBe(at(8 * DAY_MS).toISOString());
      expect(day8.counts).toEqual({ emailsSent: 0, promisesFlagged: 0, silenceFlagged: 43 });
      expect(day8.silenceFlagged.every((s) => s.finalStep === 3)).toBe(true);

      const handedOver = await db.select().from(invoices).orderBy(asc(invoices.id));
      expect(handedOver.every((i) => i.status === "chasing")).toBe(true);
      expect(handedOver.every((i) => i.attentionReason === "no_reply")).toBe(true);
      expect(handedOver.every((i) => i.attachedAt?.getTime() === at(8 * DAY_MS).getTime())).toBe(
        true,
      );
      expect(await totalEmails()).toBe(129);
      expect(await totalActivities()).toBe(1 + 43 + 129 + 43); // + 129 email_sent + 43 handed_over

      const handedRows = await db
        .select()
        .from(activityLog)
        .where(eq(activityLog.eventType, "handed_over"));
      expect(handedRows).toHaveLength(43);
      expect(handedRows[0].reason).toContain("within 24h after Final notice (step 3)");

      // Later ticks never duplicate emails and never move attached_at.
      const later = await runTick(db, { realNow: at(300_000) });
      expect(later.counts).toEqual({ emailsSent: 0, promisesFlagged: 0, silenceFlagged: 0 });
      expect(await totalEmails()).toBe(129);
      const stillHanded = await db
        .select()
        .from(invoices)
        .where(eq(invoices.invoiceNo, "INV-101"));
      expect(stillHanded[0].attachedAt?.toISOString()).toBe(at(8 * DAY_MS).toISOString());
    },
    120_000,
  );

  it(
    "2. flags promise_date_passed when an active promise alert time is reached, only for promised invoices",
    async () => {
      await startRun(db, { realNow: T0, timeScale: 86_400 });
      await runTick(db, { realNow: T0 }); // 43 reminders

      const [inv101] = await db
        .select()
        .from(invoices)
        .where(eq(invoices.invoiceNo, "INV-101"));
      const [inv102] = await db
        .select()
        .from(invoices)
        .where(eq(invoices.invoiceNo, "INV-102"));

      const alertAt = new Date(T0.getTime() + 36 * HOUR_MS); // virtual +1.5 days
      await db
        .update(invoices)
        .set({ status: "promised" })
        .where(eq(invoices.id, inv101.id));

      const [schedule] = await db
        .insert(promiseSchedule)
        .values({
          invoiceId: inv101.id,
          promisedDate: "2026-12-30",
          promisedAmountInr: inv101.amountInr,
          alertAt,
          state: "active",
        })
        .returning();

      // Stale schedule on an invoice that is not promised must be ignored.
      const [stale] = await db
        .insert(promiseSchedule)
        .values({
          invoiceId: inv102.id,
          promisedDate: "2026-12-28",
          promisedAmountInr: inv102.amountInr,
          alertAt: new Date(T0.getTime() + 1_000),
          state: "active",
        })
        .returning();

      // Virtual +1.499 days (1 real second = 1 virtual day): not due.
      const early = await runTick(db, { realNow: new Date(T0.getTime() + 1_499) });
      expect(early.counts.promisesFlagged).toBe(0);
      const [stillPromised] = await db
        .select()
        .from(invoices)
        .where(eq(invoices.id, inv101.id));
      expect(stillPromised.attentionReason).toBeNull();

      // Virtual +1.5 days exactly: INV-101 handed over, INV-102 untouched.
      const due = await runTick(db, { realNow: new Date(T0.getTime() + 1_500) });
      expect(due.virtualNow).toBe(alertAt.toISOString());
      expect(due.counts).toEqual({ emailsSent: 0, promisesFlagged: 1, silenceFlagged: 0 });
      expect(due.promisesFlagged).toEqual([
        {
          invoiceNo: "INV-101",
          customerName: "Sharma Traders",
          scheduleId: schedule.id,
          promisedDate: "2026-12-30",
          promisedAmountInr: 75090,
        },
      ]);

      const [promisedInvoice] = await db
        .select()
        .from(invoices)
        .where(eq(invoices.id, inv101.id));
      expect(promisedInvoice.status).toBe("promised");
      expect(promisedInvoice.attentionReason).toBe("promise_date_passed");
      expect(promisedInvoice.attachedAt?.toISOString()).toBe(alertAt.toISOString());

      const [promisedSchedule] = await db
        .select()
        .from(promiseSchedule)
        .where(eq(promiseSchedule.id, schedule.id));
      expect(promisedSchedule.state).toBe("alerted");

      const [ignoredSchedule] = await db
        .select()
        .from(promiseSchedule)
        .where(eq(promiseSchedule.id, stale.id));
      expect(ignoredSchedule.state).toBe("active");

      const promiseActivities = await db
        .select()
        .from(activityLog)
        .where(eq(activityLog.eventType, "promise_date_passed"));
      expect(promiseActivities).toHaveLength(1);
      expect(promiseActivities[0].invoiceId).toBe(inv101.id);
      expect(promiseActivities[0].reason).toContain("2026-12-30");

      // Re-ticking at the same instant is a no-op.
      const again = await runTick(db, { realNow: new Date(T0.getTime() + 1_500) });
      expect(again.counts.promisesFlagged).toBe(0);
    },
    60_000,
  );

  it(
    "3. admin clock controls: fast-forward, speed change preserving virtual time, validation and busy lock",
    async () => {
      const start = await startRun(db, { realNow: T0, timeScale: 2880 });
      expect(start.created).toBe(true);

      // Starting again while active is idempotent.
      const again = await startRun(db, { realNow: at(5_000), timeScale: 1 });
      expect(again.created).toBe(false);
      expect(again.run.id).toBe(start.run.id);
      expect(again.run.timeScale).toBe(2880);
      expect(again.invoicesStarted).toBe(0);

      // Another connection holds the tick lock: tick returns busy and writes nothing.
      const holder = await pool.connect();
      try {
        await holder.query("begin");
        await holder.query("select pg_advisory_xact_lock($1::bigint)", [TICK_LOCK_KEY]);
        const busy = await runTick(db, { realNow: T0 });
        expect(busy.status).toBe("busy");
        expect(busy.counts).toEqual({ emailsSent: 0, promisesFlagged: 0, silenceFlagged: 0 });
        expect(await totalEmails()).toBe(0);
        await holder.query("rollback");
      } finally {
        holder.release();
      }

      const day0 = await runTick(db, { realNow: T0 });
      expect(day0.status).toBe("ok");
      expect(day0.counts.emailsSent).toBe(43);

      // At real +10s virtual is +8h; jump to virtual day 3.
      const target = new Date(T0.getTime() + 3 * DAY_MS);
      const jumped = await fastForwardTo(db, target, { realNow: at(10_000) });
      expect(jumped.previousVirtualNow.toISOString()).toBe(at(8 * HOUR_MS).toISOString());
      expect(jumped.jumpMs).toBe(3 * DAY_MS - 8 * HOUR_MS);
      expect(jumped.virtualNow.toISOString()).toBe(target.toISOString());

      // Targets not in the future are rejected.
      await expect(
        fastForwardTo(db, new Date(target.getTime() - 1), { realNow: at(10_000) }),
      ).rejects.toMatchObject({ code: "TARGET_NOT_IN_FUTURE" });
      await expect(
        fastForwardBy(db, 0, { realNow: at(10_000) }),
      ).rejects.toMatchObject({ code: "INVALID_ADVANCE" });

      // Tick at the jumped virtual day 3 sends step 2.
      const day3 = await runTick(db, { realNow: at(10_000) });
      expect(day3.virtualNow).toBe(target.toISOString());
      expect(day3.counts.emailsSent).toBe(43);
      expect(day3.emailsSent.every((e) => e.step === 2)).toBe(true);
      expect(await totalEmails()).toBe(86);

      // Changing speed at the same real instant leaves virtualNow exactly at day 3.
      const changed = await changeTimeScale(db, 86_400, { realNow: at(10_000) });
      expect(changed.previousTimeScale).toBe(2880);
      expect(changed.run.timeScale).toBe(86_400);
      expect(changed.virtualNow.toISOString()).toBe(target.toISOString());

      const noJump = await runTick(db, { realNow: at(10_000) });
      expect(noJump.virtualNow).toBe(target.toISOString());
      expect(noJump.counts.emailsSent).toBe(0);

      // Invalid scales are rejected without changing the active run.
      for (const bad of [0, -1, Number.NaN, "fast" as unknown as number]) {
        await expect(
          changeTimeScale(db, bad, { realNow: at(10_000) }),
        ).rejects.toThrow(SchedulerError);
      }
      expect((await getActiveRun(db))?.timeScale).toBe(86_400);

      // +1 real second = +1 virtual day now: day 4 / day 6 do nothing.
      expect((await runTick(db, { realNow: at(11_000) })).counts.emailsSent).toBe(0);
      expect((await runTick(db, { realNow: at(13_000) })).counts.emailsSent).toBe(0);

      // Real +14s -> virtual day 7: final notices go out.
      const day7 = await runTick(db, { realNow: at(14_000) });
      expect(day7.virtualNow).toBe(at(7 * DAY_MS).toISOString());
      expect(day7.counts.emailsSent).toBe(43);
      expect(day7.emailsSent.every((e) => e.step === 3)).toBe(true);
      expect(await totalEmails()).toBe(129);

      // Real +15s -> virtual day 8: silence.
      const day8 = await runTick(db, { realNow: at(15_000) });
      expect(day8.virtualNow).toBe(at(8 * DAY_MS).toISOString());
      expect(day8.counts.silenceFlagged).toBe(43);

      const jumpedHour = await fastForwardBy(db, 3_600, { realNow: at(15_000) });
      expect(jumpedHour.virtualNow.toISOString()).toBe(
        new Date(at(8 * DAY_MS).getTime() + HOUR_MS).toISOString(),
      );
    },
    120_000,
  );

  it("4. resetRun wipes operational state and allows a fresh run", async () => {
    const firstRun = await startRun(db, { realNow: T0, timeScale: 2880 });
    await runTick(db, { realNow: T0 });
    expect(await totalEmails()).toBe(43);
    expect(await totalActivities()).toBe(1 + 43 + 43);

    const reset = await resetRun(db);
    expect(reset).toEqual({
      runsReset: 1,
      invoicesReset: 43,
      messagesDeleted: 43,
      activitiesDeleted: 87,
    });

    expect(await getActiveRun(db)).toBeUndefined();
    expect(await totalEmails()).toBe(0);
    expect(await totalActivities()).toBe(0);
    const [analysisCount] = await db.select({ value: count() }).from(replyAnalysis);
    const [promiseCount] = await db.select({ value: count() }).from(promiseSchedule);
    expect(Number(analysisCount?.value ?? 0)).toBe(0);
    expect(Number(promiseCount?.value ?? 0)).toBe(0);

    const afterReset = await db.select().from(invoices).orderBy(asc(invoices.id));
    expect(afterReset).toHaveLength(43);
    expect(
      afterReset.every(
        (i) =>
          i.status === "new" &&
          i.attentionReason === null &&
          i.chaseStartedAt === null &&
          i.attachedAt === null &&
          i.closedNote === null &&
          i.resumeRequestedAt === null,
      ),
    ).toBe(true);
    const stepRows = await db.select().from(playbookSteps);
    expect(stepRows).toHaveLength(3);

    const allRuns = await db.select().from(runs).orderBy(asc(runs.id));
    expect(allRuns.map((r) => r.status)).toEqual(["reset"]);

    // Reset with no active run is still safe/idempotent.
    const resetAgain = await resetRun(db);
    expect(resetAgain.runsReset).toBe(0);
    expect(resetAgain.invoicesReset).toBe(43);

    // A fresh run starts from day 0 and sends reminders again.
    const fresh = await startRun(db, { realNow: T0, timeScale: 2880 });
    expect(fresh.created).toBe(true);
    expect(fresh.run.id).toBeGreaterThan(firstRun.run.id);
    const day0 = await runTick(db, { realNow: T0 });
    expect(day0.counts.emailsSent).toBe(43);
    const thread = await outboundFor("INV-101");
    expect(thread).toHaveLength(1);
    expect(thread[0].messageId).toBe("<inv-101.step-1@followup.agent>");
  });

  it(
    "5. resume sends the next unsent step immediately and, once exhausted, reissues a final notice after the delay",
    async () => {
      await startRun(db, { realNow: T0, timeScale: 2880 });
      await runTick(db, { realNow: T0 }); // step 1 for all 43

      // ---- A. Resume while later playbook steps are still unsent ----
      const resumeAt = new Date(T0.getTime() + HOUR_MS); // virtual day 0 + 1h
      const realResume = atVirtual(HOUR_MS, 2880); // real T0 + 1.25s
      await db
        .update(invoices)
        .set({
          status: "chasing",
          attentionReason: null,
          attachedAt: null,
          resumeRequestedAt: resumeAt,
        })
        .where(eq(invoices.invoiceNo, "INV-101"));

      const resumeTick = await runTick(db, { realNow: realResume });
      expect(resumeTick.virtualNow).toBe(resumeAt.toISOString());
      expect(resumeTick.counts.emailsSent).toBe(1);
      expect(resumeTick.emailsSent[0]).toMatchObject({
        invoiceNo: "INV-101",
        step: 2,
        attempt: 1,
        messageId: "<inv-101.step-2@followup.agent>",
      });

      let thread = await outboundFor("INV-101");
      expect(thread.map((m) => m.stepNo)).toEqual([1, 2]);
      expect(thread[1].inReplyTo).toBe("<inv-101.step-1@followup.agent>");
      expect(thread[1].sentAt?.toISOString()).toBe(resumeAt.toISOString());

      const [inv101AfterResume] = await db
        .select()
        .from(invoices)
        .where(eq(invoices.invoiceNo, "INV-101"));
      expect(inv101AfterResume.resumeRequestedAt).toBeNull();
      expect(inv101AfterResume.status).toBe("chasing");
      expect(inv101AfterResume.attentionReason).toBeNull();

      const resumeLog = await db
        .select()
        .from(activityLog)
        .where(and(eq(activityLog.invoiceId, inv101AfterResume.id), eq(activityLog.eventType, "email_sent")))
        .orderBy(asc(activityLog.id));
      expect(resumeLog[1].reason).toContain("next unsent step (Follow-up) sent immediately");

      // Step 2 is not sent again; step 3 is still on the original day-7 schedule.
      expect((await runTick(db, { realNow: realResume })).counts.emailsSent).toBe(0);

      // ---- Jump to day 7; final notices go out (other invoices catch up) ----
      const day7Target = new Date(T0.getTime() + 7 * DAY_MS);
      await fastForwardTo(db, day7Target, { realNow: realResume });
      const day7 = await runTick(db, { realNow: realResume });
      expect(day7.virtualNow).toBe(day7Target.toISOString());
      // 42 invoices catch up steps 2 + 3, INV-101 gets step 3: 85 sends.
      expect(day7.counts.emailsSent).toBe(85);
      thread = await outboundFor("INV-101");
      expect(thread.map((m) => m.stepNo)).toEqual([1, 2, 3]);
      expect(await totalEmails()).toBe(129);

      // ---- Day 8: everyone is handed over as no_reply ----
      const day8Target = new Date(T0.getTime() + 8 * DAY_MS);
      await fastForwardTo(db, day8Target, { realNow: realResume });
      const day8 = await runTick(db, { realNow: realResume });
      expect(day8.counts.silenceFlagged).toBe(43);

      // ---- B. Resume after every step was already sent ----
      await db
        .update(invoices)
        .set({
          status: "chasing",
          attentionReason: null,
          attachedAt: null,
          resumeRequestedAt: day8Target,
        })
        .where(eq(invoices.invoiceNo, "INV-101"));

      // Resume pending: no old-final-notice silence re-flag, no new final yet.
      const waiting = await runTick(db, { realNow: realResume });
      expect(waiting.counts).toEqual({ emailsSent: 0, promisesFlagged: 0, silenceFlagged: 0 });
      expect(await totalEmails()).toBe(129);
      const [waitingInvoice] = await db
        .select()
        .from(invoices)
        .where(eq(invoices.invoiceNo, "INV-101"));
      expect(waitingInvoice.resumeRequestedAt?.toISOString()).toBe(day8Target.toISOString());
      expect(waitingInvoice.attentionReason).toBeNull();

      // 1h before the reissue delay elapses: still waiting.
      await fastForwardTo(
        db,
        new Date(day8Target.getTime() + FINAL_REISSUE_DELAY_MS - HOUR_MS),
        { realNow: realResume },
      );
      expect((await runTick(db, { realNow: realResume })).counts).toEqual({
        emailsSent: 0,
        promisesFlagged: 0,
        silenceFlagged: 0,
      });

      // Exactly 24h after resume: one fresh final notice for INV-101.
      const day9Target = new Date(day8Target.getTime() + FINAL_REISSUE_DELAY_MS);
      await fastForwardTo(db, day9Target, { realNow: realResume });
      const reissued = await runTick(db, { realNow: realResume });
      expect(reissued.virtualNow).toBe(day9Target.toISOString());
      expect(reissued.counts).toEqual({ emailsSent: 1, promisesFlagged: 0, silenceFlagged: 0 });
      expect(reissued.emailsSent[0]).toMatchObject({
        invoiceNo: "INV-101",
        step: 3,
        stepName: "Final notice",
        attempt: 2,
        messageId: "<inv-101.step-3.r2@followup.agent>",
      });

      thread = await outboundFor("INV-101");
      expect(thread).toHaveLength(4);
      expect(thread[3]).toMatchObject({
        stepNo: 3,
        messageId: "<inv-101.step-3.r2@followup.agent>",
        inReplyTo: "<inv-101.step-3@followup.agent>",
        references:
          "<inv-101.step-1@followup.agent> <inv-101.step-2@followup.agent> <inv-101.step-3@followup.agent>",
      });
      expect(thread[3].sentAt?.toISOString()).toBe(day9Target.toISOString());
      expect(await totalEmails()).toBe(130);

      const [reissuedInvoice] = await db
        .select()
        .from(invoices)
        .where(eq(invoices.invoiceNo, "INV-101"));
      expect(reissuedInvoice.resumeRequestedAt).toBeNull();
      expect(reissuedInvoice.attentionReason).toBeNull();

      // Grace runs again from the fresh final notice.
      await fastForwardTo(
        db,
        new Date(day9Target.getTime() + SILENCE_GRACE_MS - 1_000),
        { realNow: realResume },
      );
      expect((await runTick(db, { realNow: realResume })).counts.silenceFlagged).toBe(0);

      const day10Target = new Date(day9Target.getTime() + SILENCE_GRACE_MS);
      await fastForwardTo(db, day10Target, { realNow: realResume });
      const reflagged = await runTick(db, { realNow: realResume });
      expect(reflagged.counts).toEqual({ emailsSent: 0, promisesFlagged: 0, silenceFlagged: 1 });
      expect(reflagged.silenceFlagged[0]).toMatchObject({
        invoiceNo: "INV-101",
        finalStep: 3,
      });

      const [finalInvoice] = await db
        .select()
        .from(invoices)
        .where(eq(invoices.invoiceNo, "INV-101"));
      expect(finalInvoice.status).toBe("chasing");
      expect(finalInvoice.attentionReason).toBe("no_reply");
      expect(finalInvoice.attachedAt?.toISOString()).toBe(day10Target.toISOString());
      expect(await totalEmails()).toBe(130);
    },
    120_000,
  );

  it(
    "6. Phase 3 mail adapter: transient failures retry with backoff, failed steps stay unsent, and returned Message-IDs drive threading",
    async () => {
      // Keep just one invoice in the chase so this test only exercises one chain.
      await db
        .update(invoices)
        .set({ status: "closed" })
        .where(ne(invoices.invoiceNo, "INV-101"));
      const started = await startRun(db, { realNow: T0, timeScale: 86_400 });
      expect(started.invoicesStarted).toBe(1);

      const [inv101] = await db
        .select()
        .from(invoices)
        .where(eq(invoices.invoiceNo, "INV-101"));

      let mode: "fail" | "succeed" = "fail";
      const calls: OutboundEmail[] = [];
      const adapter: MailAdapter = {
        name: "mock-smtp",
        sendConcurrency: 1,
        async sendOutbound(email) {
          calls.push(email);
          if (mode === "fail") {
            throw Object.assign(new Error("socket hang up"), {
              code: "ECONNRESET",
            });
          }
          // Simulate a test transport (Ethereal) returning its own Message-ID
          // plus a preview URL.
          return {
            messageId: `<smtp-returned-inv-101-step-${email.stepNo}@verify.test>`,
            response: "250 OK queued",
            previewUrl: `https://ethereal.email/message/mock-${email.stepNo}`,
          };
        },
      };

      const sleeps: number[] = [];
      const retry = {
        maxAttempts: 3,
        baseDelayMs: 500,
        sleep: async (ms: number) => {
          sleeps.push(ms);
        },
      };

      // Tick 1: every try fails transiently -> 3 tries, backoff, no outbound row.
      const failedTick = await runTick(db, {
        realNow: T0,
        mailAdapter: adapter,
        retry,
      });
      expect(failedTick.counts).toEqual({
        emailsSent: 0,
        promisesFlagged: 0,
        silenceFlagged: 0,
      });
      expect(failedTick.emailsSent).toEqual([]);
      expect(failedTick.emailsFailed).toHaveLength(1);
      expect(failedTick.emailsFailed[0]).toMatchObject({
        invoiceNo: "INV-101",
        step: 1,
        stepName: "Reminder",
        toAddr: inv101.contactEmail,
        messageId: "<inv-101.step-1@followup.agent>",
        attempt: 1,
        tries: 3,
        transient: true,
        code: "ECONNRESET",
      });
      expect(calls).toHaveLength(3);
      expect(calls.every((c) => c.messageId === "<inv-101.step-1@followup.agent>")).toBe(
        true,
      );
      expect(sleeps).toEqual([500, 1000]);
      expect(await totalEmails()).toBe(0);

      const failureRows = await db
        .select()
        .from(activityLog)
        .where(eq(activityLog.eventType, "email_failed"));
      expect(failureRows).toHaveLength(1);
      expect(failureRows[0]).toMatchObject({
        invoiceId: inv101.id,
        actor: "agent",
        eventType: "email_failed",
      });
      expect(failureRows[0].reason).toContain(
        "MOCK-SMTP delivery failed after 3 attempt(s) (transient)",
      );
      expect(failureRows[0].metadataJson).toMatchObject({
        step: 1,
        attempt: 1,
        tries: 3,
        transient: true,
        code: "ECONNRESET",
        willRetry: true,
      });

      const [stillChasing] = await db
        .select()
        .from(invoices)
        .where(eq(invoices.id, inv101.id));
      expect(stillChasing.status).toBe("chasing");
      expect(stillChasing.attentionReason).toBeNull();

      // Tick 2 at the same virtual instant: the failed step is still unsent,
      // retries with the same reserved Message-ID, and stores the transport's
      // returned Message-ID.
      mode = "succeed";
      const retriedTick = await runTick(db, {
        realNow: T0,
        mailAdapter: adapter,
        retry,
      });
      expect(retriedTick.emailsFailed).toEqual([]);
      expect(retriedTick.counts).toEqual({
        emailsSent: 1,
        promisesFlagged: 0,
        silenceFlagged: 0,
      });
      expect(retriedTick.emailsSent[0]).toMatchObject({
        invoiceNo: "INV-101",
        step: 1,
        attempt: 1,
        messageId: "<smtp-returned-inv-101-step-1@verify.test>",
        previewUrl: "https://ethereal.email/message/mock-1",
      });
      expect(calls).toHaveLength(4);
      expect(calls[3].messageId).toBe("<inv-101.step-1@followup.agent>");
      expect(sleeps).toEqual([500, 1000]); // no retry sleeps on success

      const sentActivities = await db
        .select()
        .from(activityLog)
        .where(eq(activityLog.eventType, "email_sent"));
      expect(sentActivities).toHaveLength(1);
      expect(sentActivities[0].metadataJson).toMatchObject({
        previewUrl: "https://ethereal.email/message/mock-1",
        transport: "mock-smtp",
      });

      let thread = await outboundFor("INV-101");
      expect(thread).toHaveLength(1);
      expect(thread[0]).toMatchObject({
        stepNo: 1,
        messageId: "<smtp-returned-inv-101-step-1@verify.test>",
        inReplyTo: null,
        references: null,
      });

      // Tick 3 at virtual day 3 (1 real second = 1 virtual day): step 2 threads
      // onto the returned Message-ID stored for step 1.
      const day3 = await runTick(db, {
        realNow: new Date(T0.getTime() + 3_000),
        mailAdapter: adapter,
        retry,
      });
      expect(day3.counts).toEqual({
        emailsSent: 1,
        promisesFlagged: 0,
        silenceFlagged: 0,
      });
      expect(day3.emailsSent[0]).toMatchObject({
        invoiceNo: "INV-101",
        step: 2,
        attempt: 1,
        messageId: "<smtp-returned-inv-101-step-2@verify.test>",
      });

      thread = await outboundFor("INV-101");
      expect(thread.map((row) => row.stepNo)).toEqual([1, 2]);
      expect(thread[1]).toMatchObject({
        stepNo: 2,
        messageId: "<smtp-returned-inv-101-step-2@verify.test>",
        inReplyTo: "<smtp-returned-inv-101-step-1@verify.test>",
        references: "<smtp-returned-inv-101-step-1@verify.test>",
      });
      expect(await totalEmails()).toBe(2);
    },
    120_000,
  );
});
