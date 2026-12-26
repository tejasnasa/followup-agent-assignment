import { and, asc, eq, inArray, isNull, lte } from "drizzle-orm";

import type { Database } from "../../db";
import {
  activityLog,
  emailMessages,
  invoices,
  playbookSteps,
  promiseSchedule,
  runs,
  type Invoice,
  type NewActivityLogEntry,
  type NewEmailMessage,
} from "../../db/schema";
import { DAY_MS, virtualNow as computeVirtualNow } from "../clock";
import { buildMessageId, renderPlaybookStep } from "../template";
import {
  FINAL_REISSUE_DELAY_HOURS,
  FINAL_REISSUE_DELAY_MS,
  SILENCE_GRACE_HOURS,
  SILENCE_GRACE_MS,
} from "./constants";
import { tryLockForTick } from "./tx";

export interface TickSentEmail {
  invoiceNo: string;
  customerName: string;
  step: number;
  stepName: string;
  messageId: string;
  attempt: number;
  virtualSentAt: string;
}

export interface TickPromiseFlag {
  invoiceNo: string;
  customerName: string;
  scheduleId: number;
  promisedDate: string | null;
  promisedAmountInr: number | null;
}

export interface TickSilenceFlag {
  invoiceNo: string;
  customerName: string;
  finalNoticeSentAt: string;
  finalStep: number;
}

export interface TickResult {
  status: "ok" | "busy" | "no_active_run";
  runId: number | null;
  timeScale: number | null;
  realNow: string;
  virtualNow: string | null;
  emailsSent: TickSentEmail[];
  promisesFlagged: TickPromiseFlag[];
  silenceFlagged: TickSilenceFlag[];
  counts: {
    emailsSent: number;
    promisesFlagged: number;
    silenceFlagged: number;
  };
}

interface OutboundHistoryRow {
  id: number;
  invoiceId: number;
  stepNo: number | null;
  messageId: string | null;
  references: string | null;
  sentAt: Date | null;
}

type PlaybookStepRow = typeof playbookSteps.$inferSelect;

function emptyResult(
  status: TickResult["status"],
  realNow: Date,
  run?: typeof runs.$inferSelect,
  virtualNow?: Date,
): TickResult {
  return {
    status,
    runId: run?.id ?? null,
    timeScale: run?.timeScale ?? null,
    realNow: realNow.toISOString(),
    virtualNow: virtualNow?.toISOString() ?? null,
    emailsSent: [],
    promisesFlagged: [],
    silenceFlagged: [],
    counts: { emailsSent: 0, promisesFlagged: 0, silenceFlagged: 0 },
  };
}

/**
 * One idempotent scheduler pass:
 *  1. send playbook steps due on the virtual clock (plus immediate sends after
 *     a resume, and a fresh final notice once a resumed, exhausted chase waits
 *     the reissue delay),
 *  2. flag active promises whose promised date has passed,
 *  3. flag silence after the final step plus grace with no actionable reply.
 *
 * Serialized across instances with `pg_try_advisory_xact_lock`; a concurrent
 * tick returns `status: "busy"` without touching anything.
 */
export async function runTick(
  db: Database,
  options: { realNow?: Date } = {},
): Promise<TickResult> {
  const realNow = options.realNow ?? new Date();

  return db.transaction(async (tx) => {
    const acquired = await tryLockForTick(tx);
    if (!acquired) return emptyResult("busy", realNow);

    const [run] = await tx
      .select()
      .from(runs)
      .where(eq(runs.status, "active"))
      .limit(1);
    if (!run) return emptyResult("no_active_run", realNow);

    const vNow = computeVirtualNow(run, realNow);
    const steps = await tx
      .select()
      .from(playbookSteps)
      .orderBy(asc(playbookSteps.step), asc(playbookSteps.day));
    const finalStep = steps.length > 0 ? steps[steps.length - 1] : null;

    const allInvoices = await tx
      .select()
      .from(invoices)
      .orderBy(asc(invoices.id));
    const invoiceById = new Map<number, Invoice>(
      allInvoices.map((invoice) => [invoice.id, invoice]),
    );

    const outboundRows = await tx
      .select({
        id: emailMessages.id,
        invoiceId: emailMessages.invoiceId,
        stepNo: emailMessages.stepNo,
        messageId: emailMessages.messageId,
        references: emailMessages.references,
        sentAt: emailMessages.sentAt,
      })
      .from(emailMessages)
      .where(eq(emailMessages.direction, "out"))
      .orderBy(asc(emailMessages.id));

    const historyByInvoice = new Map<number, OutboundHistoryRow[]>();
    for (const row of outboundRows) {
      const list = historyByInvoice.get(row.invoiceId);
      if (list) list.push(row);
      else historyByInvoice.set(row.invoiceId, [row]);
    }

    const fromAddr =
      process.env.EMAIL_FROM ||
      process.env.SMTP_FROM ||
      "Accounts Receivable <accounts@followup.agent>";

    const newEmails: NewEmailMessage[] = [];
    const newActivities: NewActivityLogEntry[] = [];
    const emailsSent: TickSentEmail[] = [];
    const silenceFlagged: TickSilenceFlag[] = [];
    const silenceInvoiceIds: number[] = [];
    const clearResumeInvoiceIds: number[] = [];

    // -----------------------------------------------------------------------
    // 1 + 3. Chasing invoices: send due steps, then check for silence.
    // -----------------------------------------------------------------------
    for (const invoice of allInvoices) {
      if (invoice.status !== "chasing" || invoice.attentionReason !== null) {
        continue;
      }
      const chaseStartedAt = invoice.chaseStartedAt;
      if (!chaseStartedAt) continue;

      const history = historyByInvoice.get(invoice.id) ?? [];
      if (!historyByInvoice.has(invoice.id)) {
        historyByInvoice.set(invoice.id, history);
      }
      const sentSteps = new Set<number>();
      for (const row of history) {
        if (typeof row.stepNo === "number") sentSteps.add(row.stepNo);
      }

      const pushSend = (step: PlaybookStepRow, kind: "scheduled" | "resume_next" | "resume_final") => {
        const attempt =
          history.filter((row) => row.stepNo === step.step).length + 1;
        const messageId = buildMessageId(invoice.invoiceNo, step.step, attempt);
        const last = history[history.length - 1];
        const inReplyTo = last?.messageId ?? null;
        const references = last
          ? [last.references, last.messageId].filter(Boolean).join(" ") || null
          : null;
        const rendered = renderPlaybookStep(step, invoice);
        const sentAt = vNow;

        newEmails.push({
          invoiceId: invoice.id,
          direction: "out",
          stepNo: step.step,
          messageId,
          inReplyTo,
          references,
          fromAddr,
          toAddr: invoice.contactEmail,
          subject: rendered.subject,
          body: rendered.body,
          sentAt,
          receivedAt: null,
          uid: null,
        });
        history.push({
          id: -(newEmails.length),
          invoiceId: invoice.id,
          stepNo: step.step,
          messageId,
          references,
          sentAt,
        });
        sentSteps.add(step.step);

        const reason =
          kind === "resume_next"
            ? `Chase resumed \u2014 next unsent step (${step.name}) sent immediately`
            : kind === "resume_final"
              ? `Chase resumed \u2014 fresh ${step.name} sent ${FINAL_REISSUE_DELAY_HOURS}h after resume`
              : step.day === 0
                ? `Day 0 of playbook \u2014 ${step.name}`
                : `Day ${step.day} of playbook \u2014 ${step.name} due`;

        const virtualDay = (vNow.getTime() - chaseStartedAt.getTime()) / DAY_MS;
        emailsSent.push({
          invoiceNo: invoice.invoiceNo,
          customerName: invoice.customerName,
          step: step.step,
          stepName: step.name,
          messageId,
          attempt,
          virtualSentAt: sentAt.toISOString(),
        });
        newActivities.push({
          virtualTs: vNow,
          realTs: realNow,
          invoiceId: invoice.id,
          actor: "agent",
          eventType: "email_sent",
          summary: `Sent ${step.name} (step ${step.step}) to ${invoice.customerName} for ${invoice.invoiceNo}`,
          reason,
          metadataJson: {
            invoiceNo: invoice.invoiceNo,
            customerName: invoice.customerName,
            contactEmail: invoice.contactEmail,
            step: step.step,
            stepName: step.name,
            attempt,
            messageId,
            inReplyTo,
            references,
            virtualDay: Number(virtualDay.toFixed(4)),
            kind,
          },
        });
      };

      const resumeAt = invoice.resumeRequestedAt;
      let resumeCleared = false;

      if (resumeAt && resumeAt.getTime() <= vNow.getTime()) {
        const unsent = steps.filter((step) => !sentSteps.has(step.step));
        if (unsent.length > 0) {
          // Resume starts the next unsent playbook step immediately.
          pushSend(unsent[0], "resume_next");
          resumeCleared = true;
        } else if (
          finalStep &&
          vNow.getTime() >= resumeAt.getTime() + FINAL_REISSUE_DELAY_MS
        ) {
          // Every step was already sent: issue a fresh final notice.
          pushSend(finalStep, "resume_final");
          resumeCleared = true;
        }
      }

      // Steps due by the original chase schedule (also catches up if the
      // clock was fast-forwarded past several step days).
      for (const step of steps) {
        if (sentSteps.has(step.step)) continue;
        const dueAt = chaseStartedAt.getTime() + step.day * DAY_MS;
        if (dueAt <= vNow.getTime()) pushSend(step, "scheduled");
        else break;
      }

      if (resumeCleared) clearResumeInvoiceIds.push(invoice.id);

      // Silence: final notice sent, grace elapsed, still chasing + no attention.
      // Skip while a resume is pending so an old final notice cannot re-flag
      // the invoice during the reissue delay.
      if (finalStep && invoice.resumeRequestedAt === null) {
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
        if (
          latestFinalSentAt &&
          vNow.getTime() - latestFinalSentAt.getTime() >= SILENCE_GRACE_MS
        ) {
          silenceInvoiceIds.push(invoice.id);
          silenceFlagged.push({
            invoiceNo: invoice.invoiceNo,
            customerName: invoice.customerName,
            finalNoticeSentAt: latestFinalSentAt.toISOString(),
            finalStep: finalStep.step,
          });
          newActivities.push({
            virtualTs: vNow,
            realTs: realNow,
            invoiceId: invoice.id,
            actor: "agent",
            eventType: "handed_over",
            summary: `Handed over ${invoice.invoiceNo} to workspace: no reply after final notice`,
            reason: `No actionable reply within ${SILENCE_GRACE_HOURS}h after ${finalStep.name} (step ${finalStep.step}) sent at ${latestFinalSentAt.toISOString()}`,
            metadataJson: {
              invoiceNo: invoice.invoiceNo,
              customerName: invoice.customerName,
              attentionReason: "no_reply",
              finalStep: finalStep.step,
              finalNoticeSentAt: latestFinalSentAt.toISOString(),
              graceHours: SILENCE_GRACE_HOURS,
            },
          });
        }
      }
    }

    // -----------------------------------------------------------------------
    // 2. Active promises whose promised date (09:00 IST) has passed.
    // -----------------------------------------------------------------------
    const duePromises = await tx
      .select()
      .from(promiseSchedule)
      .where(
        and(
          eq(promiseSchedule.state, "active"),
          lte(promiseSchedule.alertAt, vNow),
        ),
      )
      .orderBy(asc(promiseSchedule.id));

    const promisesFlagged: TickPromiseFlag[] = [];
    const promiseInvoiceIds: number[] = [];
    const promiseScheduleIds: number[] = [];

    for (const schedule of duePromises) {
      const invoice = invoiceById.get(schedule.invoiceId);
      if (
        !invoice ||
        invoice.status !== "promised" ||
        invoice.attentionReason !== null
      ) {
        continue;
      }
      promisesFlagged.push({
        invoiceNo: invoice.invoiceNo,
        customerName: invoice.customerName,
        scheduleId: schedule.id,
        promisedDate: schedule.promisedDate,
        promisedAmountInr: schedule.promisedAmountInr,
      });
      promiseInvoiceIds.push(invoice.id);
      promiseScheduleIds.push(schedule.id);
      newActivities.push({
        virtualTs: vNow,
        realTs: realNow,
        invoiceId: invoice.id,
        actor: "agent",
        eventType: "promise_date_passed",
        summary: `Promise date passed for ${invoice.invoiceNo} \u2014 ${invoice.customerName}`,
        reason: schedule.promisedDate
          ? `No payment recorded by promised date ${schedule.promisedDate}; handed over to workspace`
          : "Promise was recorded without a date and payment is still missing; handed over to workspace",
        metadataJson: {
          invoiceNo: invoice.invoiceNo,
          scheduleId: schedule.id,
          attentionReason: "promise_date_passed",
          promisedDate: schedule.promisedDate,
          promisedAmountInr: schedule.promisedAmountInr,
          alertAt: schedule.alertAt.toISOString(),
        },
      });
    }

    // -----------------------------------------------------------------------
    // Writes (all inside the same transaction + advisory lock).
    // -----------------------------------------------------------------------
    if (newEmails.length > 0) {
      await tx.insert(emailMessages).values(newEmails);
    }

    if (clearResumeInvoiceIds.length > 0) {
      await tx
        .update(invoices)
        .set({ resumeRequestedAt: null })
        .where(inArray(invoices.id, clearResumeInvoiceIds));
    }

    if (silenceInvoiceIds.length > 0) {
      await tx
        .update(invoices)
        .set({ attentionReason: "no_reply", attachedAt: vNow })
        .where(
          and(
            inArray(invoices.id, silenceInvoiceIds),
            isNull(invoices.attentionReason),
          ),
        );
    }

    if (promiseInvoiceIds.length > 0) {
      await tx
        .update(invoices)
        .set({ attentionReason: "promise_date_passed", attachedAt: vNow })
        .where(
          and(
            inArray(invoices.id, promiseInvoiceIds),
            isNull(invoices.attentionReason),
          ),
        );
      await tx
        .update(promiseSchedule)
        .set({ state: "alerted" })
        .where(inArray(promiseSchedule.id, promiseScheduleIds));
    }

    if (newActivities.length > 0) {
      await tx.insert(activityLog).values(newActivities);
    }

    return {
      status: "ok",
      runId: run.id,
      timeScale: run.timeScale,
      realNow: realNow.toISOString(),
      virtualNow: vNow.toISOString(),
      emailsSent,
      promisesFlagged,
      silenceFlagged,
      counts: {
        emailsSent: emailsSent.length,
        promisesFlagged: promisesFlagged.length,
        silenceFlagged: silenceFlagged.length,
      },
    };
  });
}
