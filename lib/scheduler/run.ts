import { count, eq, sql } from "drizzle-orm";

import type { Database, DbTransaction } from "../../db";
import {
  activityLog,
  emailMessages,
  invoices,
  runs,
  type NewActivityLogEntry,
  type Run,
} from "../../db/schema";
import {
  assertTimeScale,
  formatDuration,
  getEnvTimeScale,
  offsetAfterFastForward,
  offsetAfterScaleChange,
  roundOffsetSeconds,
  virtualNow as computeVirtualNow,
} from "../clock";
import { SchedulerError } from "../errors";
import { lockForAdmin } from "./tx";

export interface StartRunOptions {
  realNow?: Date;
  /** Defaults to TIME_SCALE from the environment (2880 if unset). */
  timeScale?: number;
}

export interface StartRunResult {
  run: Run;
  created: boolean;
  invoicesStarted: number;
  virtualNow: Date;
}

export async function getActiveRun(db: Database): Promise<Run | undefined> {
  const [run] = await db
    .select()
    .from(runs)
    .where(eq(runs.status, "active"))
    .limit(1);
  return run;
}

async function requireActiveRun(tx: DbTransaction): Promise<Run> {
  const [run] = await tx
    .select()
    .from(runs)
    .where(eq(runs.status, "active"))
    .limit(1);
  if (!run) {
    throw new SchedulerError(
      "NO_ACTIVE_RUN",
      "There is no active run. Start a run first.",
      409,
    );
  }
  return run;
}

/**
 * Start a run (idempotent: an existing active run is returned untouched).
 * Moves every NEW invoice to CHASING with chase_started_at = virtual start.
 */
export async function startRun(
  db: Database,
  options: StartRunOptions = {},
): Promise<StartRunResult> {
  const realNow = options.realNow ?? new Date();

  return db.transaction(async (tx) => {
    await lockForAdmin(tx);

    const [existing] = await tx
      .select()
      .from(runs)
      .where(eq(runs.status, "active"))
      .limit(1);
    if (existing) {
      return {
        run: existing,
        created: false,
        invoicesStarted: 0,
        virtualNow: computeVirtualNow(existing, realNow),
      };
    }

    const timeScale =
      options.timeScale === undefined
        ? getEnvTimeScale()
        : assertTimeScale(options.timeScale);
    const [created] = await tx
      .insert(runs)
      .values({
        startedAtReal: realNow,
        timeScale,
        virtualOffsetSeconds: 0,
        status: "active",
      })
      .returning();
    const vNow = computeVirtualNow(created, realNow);

    const started = await tx
      .update(invoices)
      .set({ status: "chasing", chaseStartedAt: vNow })
      .where(eq(invoices.status, "new"))
      .returning({
        id: invoices.id,
        invoiceNo: invoices.invoiceNo,
        customerName: invoices.customerName,
      });

    const activities: NewActivityLogEntry[] = [
      {
        virtualTs: vNow,
        realTs: realNow,
        actor: "human",
        eventType: "run_started",
        summary: `Follow-up run #${created.id} started at ${timeScale}\u00d7 speed`,
        reason: `Admin control \u2014 virtual clock started at ${vNow.toISOString()}`,
        metadataJson: {
          runId: created.id,
          timeScale,
          virtualNow: vNow.toISOString(),
        },
      },
      ...started.map((invoice) => ({
        virtualTs: vNow,
        realTs: realNow,
        invoiceId: invoice.id,
        actor: "agent" as const,
        eventType: "status_changed",
        summary: `Started chasing ${invoice.invoiceNo} \u2014 ${invoice.customerName}`,
        reason: "Run started \u2014 day 0 reminder is now due",
        metadataJson: {
          invoiceNo: invoice.invoiceNo,
          from: "new",
          to: "chasing",
        },
      })),
    ];
    await tx.insert(activityLog).values(activities);

    return {
      run: created,
      created: true,
      invoicesStarted: started.length,
      virtualNow: vNow,
    };
  });
}

export interface ResetRunResult {
  runsReset: number;
  invoicesReset: number;
  messagesDeleted: number;
  activitiesDeleted: number;
}

/**
 * Reset the demo: mark active runs reset, wipe operational data and put all
 * invoices back to NEW. Playbook steps and invoices are kept.
 */
export async function resetRun(db: Database): Promise<ResetRunResult> {
  return db.transaction(async (tx) => {
    await lockForAdmin(tx);

    const [messageCount] = await tx.select({ value: count() }).from(emailMessages);
    const [activityCount] = await tx.select({ value: count() }).from(activityLog);

    const resetRuns = await tx
      .update(runs)
      .set({ status: "reset" })
      .where(eq(runs.status, "active"))
      .returning({ id: runs.id });

    await tx.execute(
      sql`truncate table activity_log, reply_matches, reply_analysis, promise_schedule, email_messages restart identity cascade`,
    );

    const resetInvoices = await tx
      .update(invoices)
      .set({
        status: "new",
        attentionReason: null,
        chaseStartedAt: null,
        attachedAt: null,
        closedNote: null,
        resumeRequestedAt: null,
      })
      .returning({ id: invoices.id });

    return {
      runsReset: resetRuns.length,
      invoicesReset: resetInvoices.length,
      messagesDeleted: Number(messageCount?.value ?? 0),
      activitiesDeleted: Number(activityCount?.value ?? 0),
    };
  });
}

export interface ClockChangeResult {
  run: Run;
  previousTimeScale: number;
  previousVirtualNow: Date;
  virtualNow: Date;
}

/** Change speed while holding virtualNow continuous at the real instant. */
export async function changeTimeScale(
  db: Database,
  newTimeScale: number,
  options: { realNow?: Date } = {},
): Promise<ClockChangeResult> {
  const timeScale = assertTimeScale(newTimeScale);
  const realNow = options.realNow ?? new Date();

  return db.transaction(async (tx) => {
    await lockForAdmin(tx);
    const run = await requireActiveRun(tx);
    const previousVirtualNow = computeVirtualNow(run, realNow);
    const virtualOffsetSeconds = roundOffsetSeconds(
      offsetAfterScaleChange(run, timeScale, realNow),
    );
    const [updated] = await tx
      .update(runs)
      .set({ timeScale, virtualOffsetSeconds })
      .where(eq(runs.id, run.id))
      .returning();
    const vNow = computeVirtualNow(updated, realNow);

    await tx.insert(activityLog).values({
      virtualTs: vNow,
      realTs: realNow,
      actor: "human",
      eventType: "human_action",
      summary: `Speed changed from ${run.timeScale}\u00d7 to ${timeScale}\u00d7`,
      reason: `Admin control \u2014 virtual clock held at ${vNow.toISOString()}`,
      metadataJson: {
        action: "change_time_scale",
        from: run.timeScale,
        to: timeScale,
        previousVirtualNow: previousVirtualNow.toISOString(),
        virtualNow: vNow.toISOString(),
      },
    });

    return {
      run: updated,
      previousTimeScale: run.timeScale,
      previousVirtualNow,
      virtualNow: vNow,
    };
  });
}

export interface FastForwardResult {
  run: Run;
  previousVirtualNow: Date;
  virtualNow: Date;
  jumpMs: number;
}

async function performFastForward(
  db: Database,
  resolveTarget: (currentVirtualNow: Date) => Date,
  realNow: Date,
): Promise<FastForwardResult> {
  return db.transaction(async (tx) => {
    await lockForAdmin(tx);
    const run = await requireActiveRun(tx);
    const target = resolveTarget(computeVirtualNow(run, realNow));
    const plan = offsetAfterFastForward(run, target, realNow);
    const virtualOffsetSeconds = roundOffsetSeconds(plan.offsetSeconds);
    const [updated] = await tx
      .update(runs)
      .set({ virtualOffsetSeconds })
      .where(eq(runs.id, run.id))
      .returning();
    const vNow = computeVirtualNow(updated, realNow);

    await tx.insert(activityLog).values({
      virtualTs: vNow,
      realTs: realNow,
      actor: "human",
      eventType: "human_action",
      summary: `Clock fast-forwarded by ${formatDuration(plan.jumpMs)} to ${vNow.toISOString()}`,
      reason: `Admin control \u2014 jumped from ${plan.previousVirtualNow.toISOString()}`,
      metadataJson: {
        action: "fast_forward",
        from: plan.previousVirtualNow.toISOString(),
        to: vNow.toISOString(),
        jumpMs: plan.jumpMs,
        virtualOffsetSeconds,
      },
    });

    return {
      run: updated,
      previousVirtualNow: plan.previousVirtualNow,
      virtualNow: vNow,
      jumpMs: plan.jumpMs,
    };
  });
}

/** Move the virtual clock forward so it equals `targetVirtual` at `realNow`. */
export async function fastForwardTo(
  db: Database,
  targetVirtual: Date | string,
  options: { realNow?: Date } = {},
): Promise<FastForwardResult> {
  const realNow = options.realNow ?? new Date();
  const target =
    targetVirtual instanceof Date ? targetVirtual : new Date(targetVirtual);
  return performFastForward(db, () => target, realNow);
}

/** Move the virtual clock forward by `seconds` of virtual time. */
export async function fastForwardBy(
  db: Database,
  seconds: number,
  options: { realNow?: Date } = {},
): Promise<FastForwardResult> {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    throw new SchedulerError(
      "INVALID_ADVANCE",
      "seconds must be a finite number greater than 0",
      400,
    );
  }
  const realNow = options.realNow ?? new Date();
  return performFastForward(
    db,
    (current) => new Date(current.getTime() + seconds * 1000),
    realNow,
  );
}
