import {
  DAY_MS,
} from "../clock";
import type { AttentionReason, InvoiceStatus } from "../domain";
import {
  FINAL_REISSUE_DELAY_MS,
  SILENCE_GRACE_HOURS,
  SILENCE_GRACE_MS,
} from "../scheduler/constants";

/**
 * Phase 7 "next scheduled step & virtual due time" calculation.
 *
 * This is a pure read-only mirror of the scheduler's priority rules:
 *   1. a pending resume sends the next unsent step immediately, or waits the
 *      final-reissue delay when every step was already sent;
 *   2. otherwise the next unsent playbook step is due at
 *      chase_started_at + step.day days;
 *   3. after all steps are sent, the next event is the no-reply handover at
 *      last final-notice sent time + grace;
 *   4. a live promise's next event is its promise-date check at 09:00 IST.
 */

export type NextStepKind =
  | "playbook_step"
  | "final_reissue"
  | "no_reply_check"
  | "promise_check";

export interface NextStepPlan {
  kind: NextStepKind;
  label: string;
  /** Playbook step number when applicable. */
  step: number | null;
  dueAt: Date;
  overdue: boolean;
}

export interface NextStepInvoiceInput {
  status: InvoiceStatus;
  attentionReason: AttentionReason | null;
  chaseStartedAt: Date | null;
  resumeRequestedAt: Date | null;
}

export interface NextStepHistoryRow {
  stepNo: number | null;
  sentAt: Date | null;
}

export interface NextStepPlaybookStep {
  step: number;
  name: string;
  day: number;
}

export interface ComputeNextStepInput {
  invoice: NextStepInvoiceInput;
  history: readonly NextStepHistoryRow[];
  steps: readonly NextStepPlaybookStep[];
  /** Active/alerted promise schedule alert time for a non-handed-over promised invoice. */
  promiseAlertAt?: Date | null;
  virtualNow: Date;
}

export function computeNextStep({
  invoice,
  history,
  steps,
  promiseAlertAt,
  virtualNow,
}: ComputeNextStepInput): NextStepPlan | null {
  const vNowMs = virtualNow.getTime();

  // Handed-over or terminal invoices have no automated next step.
  if (invoice.attentionReason !== null) return null;

  if (invoice.status === "promised") {
    if (!promiseAlertAt) return null;
    return {
      kind: "promise_check",
      label: "Promise date check",
      step: null,
      dueAt: promiseAlertAt,
      overdue: promiseAlertAt.getTime() <= vNowMs,
    };
  }

  if (invoice.status !== "chasing" || invoice.chaseStartedAt === null) {
    return null;
  }

  const orderedSteps = [...steps].sort(
    (a, b) => a.step - b.step || a.day - b.day,
  );
  const finalStep = orderedSteps.length > 0 ? orderedSteps[orderedSteps.length - 1] : null;
  const sentSteps = new Set<number>();
  for (const row of history) {
    if (row.stepNo !== null) sentSteps.add(row.stepNo);
  }
  // Playbook steps are sequential: if a later step was sent, earlier steps are
  // already behind us even if an old outbound row is missing from history.
  const highestSentStep =
    sentSteps.size > 0 ? Math.max(...sentSteps) : Number.NEGATIVE_INFINITY;
  const unsent = orderedSteps.filter((step) => step.step > highestSentStep);

  const stepPlan = (step: NextStepPlaybookStep, dueAt: Date): NextStepPlan => ({
    kind: "playbook_step",
    label: `Step ${step.step} · ${step.name}`,
    step: step.step,
    dueAt,
    overdue: dueAt.getTime() <= vNowMs,
  });

  const resumeAt = invoice.resumeRequestedAt;
  if (resumeAt !== null) {
    if (unsent.length > 0) {
      // Resume is queued: next unsent step goes out at resume time (immediately
      // once resume_at <= now).
      return stepPlan(unsent[0], resumeAt);
    }
    if (finalStep) {
      const dueAt = new Date(resumeAt.getTime() + FINAL_REISSUE_DELAY_MS);
      return {
        kind: "final_reissue",
        label: `Fresh ${finalStep.name} after resume`,
        step: finalStep.step,
        dueAt,
        overdue: dueAt.getTime() <= vNowMs,
      };
    }
    return null;
  }

  if (unsent.length > 0) {
    const next = unsent[0];
    const dueAt = new Date(
      invoice.chaseStartedAt.getTime() + next.day * DAY_MS,
    );
    return stepPlan(next, dueAt);
  }

  if (finalStep) {
    let latestFinalSentAt: Date | null = null;
    for (const row of history) {
      if (
        row.stepNo === finalStep.step &&
        row.sentAt &&
        (!latestFinalSentAt || row.sentAt > latestFinalSentAt)
      ) {
        latestFinalSentAt = row.sentAt;
      }
    }
    if (latestFinalSentAt) {
      const dueAt = new Date(latestFinalSentAt.getTime() + SILENCE_GRACE_MS);
      return {
        kind: "no_reply_check",
        label: `No-reply check (${SILENCE_GRACE_HOURS}h after ${finalStep.name})`,
        step: finalStep.step,
        dueAt,
        overdue: dueAt.getTime() <= vNowMs,
      };
    }
  }

  return null;
}
