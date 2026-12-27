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
import {
  MailDeliveryError,
  createMailAdapterFromEnv,
  describeError,
  getMailFrom,
  getMailRetryOptionsFromEnv,
  getErrorCode,
  getResponseCode,
  isTransientMailError,
  sendWithRetry,
  type MailAdapter,
  type OutboundEmail,
  type RetryOptions,
} from "../mail";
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
  /** Test-transport preview URL (e.g. Ethereal), when the transport returns one. */
  previewUrl?: string;
}

export interface TickEmailFailure {
  invoiceNo: string;
  customerName: string;
  step: number;
  stepName: string;
  toAddr: string;
  messageId: string;
  /** Delivery round for this step (1 = first send, 2 = fresh notice after resume). */
  attempt: number;
  /** Transport tries made before giving up (includes retries). */
  tries: number;
  transient: boolean;
  code: string | null;
  responseCode: number | null;
  error: string;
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
  /** Failed sends whose steps stayed unsent for retry on a later tick. */
  emailsFailed: TickEmailFailure[];
  promisesFlagged: TickPromiseFlag[];
  silenceFlagged: TickSilenceFlag[];
  counts: {
    emailsSent: number;
    promisesFlagged: number;
    silenceFlagged: number;
  };
}

export interface RunTickOptions {
  realNow?: Date;
  /** Custom transport (tests). Defaults to env: sim unless MAIL_TRANSPORT=smtp. */
  mailAdapter?: MailAdapter;
  retry?: RetryOptions;
  sendConcurrency?: number;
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
type SendKind = "scheduled" | "resume_next" | "resume_final";

interface ChasingOutcome {
  invoiceId: number;
  emails: NewEmailMessage[];
  emailsSent: TickSentEmail[];
  emailsFailed: TickEmailFailure[];
  activities: NewActivityLogEntry[];
  clearResume: boolean;
  silence?: { flag: TickSilenceFlag; activity: NewActivityLogEntry };
}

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
    emailsFailed: [],
    promisesFlagged: [],
    silenceFlagged: [],
    counts: { emailsSent: 0, promisesFlagged: 0, silenceFlagged: 0 },
  };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, Math.trunc(limit)), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const current = nextIndex;
        nextIndex += 1;
        if (current >= items.length) return;
        results[current] = await worker(items[current], current);
      }
    }),
  );
  return results;
}

/**
 * Process one chasing invoice: send any due steps in playbook order through
 * the mail adapter, then check silence based only on emails that actually
 * succeeded. A failed send stops this invoice's chain for the tick so later
 * steps never reference an unsent parent; the failed step stays unsent and is
 * retried on the next tick.
 */
async function processChasingInvoice(args: {
  invoice: Invoice;
  history: OutboundHistoryRow[];
  steps: PlaybookStepRow[];
  finalStep: PlaybookStepRow | null;
  vNow: Date;
  realNow: Date;
  fromAddr: string;
  adapter: MailAdapter;
  retry: RetryOptions;
}): Promise<ChasingOutcome> {
  const { invoice, steps, finalStep, vNow, realNow, fromAddr, adapter, retry } =
    args;
  const chaseStartedAt = invoice.chaseStartedAt;
  if (!chaseStartedAt) {
    throw new Error(`Chasing invoice ${invoice.invoiceNo} has no chase_started_at`);
  }

  const history = [...args.history];
  const outcome: ChasingOutcome = {
    invoiceId: invoice.id,
    emails: [],
    emailsSent: [],
    emailsFailed: [],
    activities: [],
    clearResume: false,
  };
  const sentSteps = new Set<number>();
  for (const row of history) {
    if (typeof row.stepNo === "number") sentSteps.add(row.stepNo);
  }

  const sendStep = async (
    step: PlaybookStepRow,
    kind: SendKind,
  ): Promise<boolean> => {
    const attempt = history.filter((row) => row.stepNo === step.step).length + 1;
    const messageId = buildMessageId(invoice.invoiceNo, step.step, attempt);
    const last = history[history.length - 1];
    const inReplyTo = last?.messageId ?? null;
    const references = last
      ? [last.references, last.messageId].filter(Boolean).join(" ") || null
      : null;
    const rendered = renderPlaybookStep(step, invoice);
    const sentAt = vNow;
    const outbound: OutboundEmail = {
      invoiceId: invoice.id,
      invoiceNo: invoice.invoiceNo,
      customerName: invoice.customerName,
      stepNo: step.step,
      stepName: step.name,
      attempt,
      messageId,
      inReplyTo,
      references,
      from: fromAddr,
      to: invoice.contactEmail,
      subject: rendered.subject,
      body: rendered.body,
      sentAt,
    };

    try {
      const result = await sendWithRetry(adapter, outbound, retry);
      // Store the Message-ID returned by the transport; it is normally the
      // deterministic value we supplied, and later steps thread from this.
      const storedMessageId =
        typeof result.messageId === "string" && result.messageId.trim() !== ""
          ? result.messageId.trim()
          : messageId;
      const previewUrl =
        typeof result.previewUrl === "string" && result.previewUrl.trim() !== ""
          ? result.previewUrl.trim()
          : undefined;

      outcome.emails.push({
        invoiceId: invoice.id,
        direction: "out",
        stepNo: step.step,
        messageId: storedMessageId,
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
        id: -(outcome.emails.length),
        invoiceId: invoice.id,
        stepNo: step.step,
        messageId: storedMessageId,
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
      outcome.emailsSent.push({
        invoiceNo: invoice.invoiceNo,
        customerName: invoice.customerName,
        step: step.step,
        stepName: step.name,
        messageId: storedMessageId,
        attempt,
        virtualSentAt: sentAt.toISOString(),
        ...(previewUrl ? { previewUrl } : {}),
      });
      outcome.activities.push({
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
          messageId: storedMessageId,
          inReplyTo,
          references,
          virtualDay: Number(virtualDay.toFixed(4)),
          kind,
          transport: adapter.name,
          previewUrl: previewUrl ?? null,
        },
      });
      return true;
    } catch (error) {
      const delivery =
        error instanceof MailDeliveryError
          ? error
          : new MailDeliveryError(
              `Delivery failed after 1 attempt(s): ${describeError(error)}`,
              {
                attempts: 1,
                transient: isTransientMailError(error),
                code: getErrorCode(error),
                responseCode: getResponseCode(error),
                cause: error,
              },
            );

      const failure: TickEmailFailure = {
        invoiceNo: invoice.invoiceNo,
        customerName: invoice.customerName,
        step: step.step,
        stepName: step.name,
        toAddr: invoice.contactEmail,
        messageId,
        attempt,
        tries: delivery.attempts,
        transient: delivery.transient,
        code: delivery.code,
        responseCode: delivery.responseCode,
        error: delivery.message,
      };
      outcome.emailsFailed.push(failure);
      outcome.activities.push({
        virtualTs: vNow,
        realTs: realNow,
        invoiceId: invoice.id,
        actor: "agent",
        eventType: "email_failed",
        summary: `Failed to send ${step.name} (step ${step.step}) to ${invoice.customerName} for ${invoice.invoiceNo}`,
        reason: `${adapter.name.toUpperCase()} delivery failed after ${delivery.attempts} attempt(s) (${delivery.transient ? "transient" : "permanent"}): ${delivery.message}`,
        metadataJson: {
          invoiceNo: invoice.invoiceNo,
          customerName: invoice.customerName,
          contactEmail: invoice.contactEmail,
          step: step.step,
          stepName: step.name,
          attempt,
          tries: delivery.attempts,
          messageId,
          inReplyTo,
          references,
          kind,
          transient: delivery.transient,
          code: delivery.code,
          responseCode: delivery.responseCode,
          error: delivery.message,
          transport: adapter.name,
          willRetry: true,
        },
      });
      return false;
    }
  };

  const resumeAt = invoice.resumeRequestedAt;
  let failed = false;

  if (resumeAt && resumeAt.getTime() <= vNow.getTime()) {
    const unsent = steps.filter((step) => !sentSteps.has(step.step));
    if (unsent.length > 0) {
      // Resume starts the next unsent playbook step immediately.
      if (await sendStep(unsent[0], "resume_next")) {
        outcome.clearResume = true;
      } else {
        failed = true;
      }
    } else if (
      finalStep &&
      vNow.getTime() >= resumeAt.getTime() + FINAL_REISSUE_DELAY_MS
    ) {
      // Every step was already sent: issue a fresh final notice.
      if (await sendStep(finalStep, "resume_final")) {
        outcome.clearResume = true;
      } else {
        failed = true;
      }
    }
  }

  if (!failed) {
    // Steps due by the original chase schedule (also catches up if the clock
    // was fast-forwarded past several step days).
    for (const step of steps) {
      if (sentSteps.has(step.step)) continue;
      const dueAt = chaseStartedAt.getTime() + step.day * DAY_MS;
      if (dueAt <= vNow.getTime()) {
        if (!(await sendStep(step, "scheduled"))) break;
      } else {
        break;
      }
    }
  }

  // Silence: final notice sent, grace elapsed, still chasing + no attention.
  // Skip while a resume is pending so an old final notice cannot re-flag the
  // invoice during the reissue delay.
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
      const finalNoticeSentAt = latestFinalSentAt.toISOString();
      outcome.silence = {
        flag: {
          invoiceNo: invoice.invoiceNo,
          customerName: invoice.customerName,
          finalNoticeSentAt,
          finalStep: finalStep.step,
        },
        activity: {
          virtualTs: vNow,
          realTs: realNow,
          invoiceId: invoice.id,
          actor: "agent",
          eventType: "handed_over",
          summary: `Handed over ${invoice.invoiceNo} to workspace: no reply after final notice`,
          reason: `No actionable reply within ${SILENCE_GRACE_HOURS}h after ${finalStep.name} (step ${finalStep.step}) sent at ${finalNoticeSentAt}`,
          metadataJson: {
            invoiceNo: invoice.invoiceNo,
            customerName: invoice.customerName,
            attentionReason: "no_reply",
            finalStep: finalStep.step,
            finalNoticeSentAt,
            graceHours: SILENCE_GRACE_HOURS,
          },
        },
      };
    }
  }

  return outcome;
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
 *
 * Transport is pluggable via MailAdapter: `sim` writes only to email_messages
 * (the default), while `smtp` sends real mail with Nodemailer and retries
 * transient failures with exponential backoff. Failed steps leave no outbound
 * row, remain unsent, and are retried on the next tick.
 */
export async function runTick(
  db: Database,
  options: RunTickOptions = {},
): Promise<TickResult> {
  const realNow = options.realNow ?? new Date();
  let adapter: MailAdapter | null = options.mailAdapter ?? null;

  try {
    return await db.transaction(async (tx) => {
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
        if (row.invoiceId === null) continue;
        const historyRow: OutboundHistoryRow = { ...row, invoiceId: row.invoiceId };
        const list = historyByInvoice.get(historyRow.invoiceId);
        if (list) list.push(historyRow);
        else historyByInvoice.set(historyRow.invoiceId, [historyRow]);
      }

      const fromAddr = getMailFrom(process.env);
      const retryOptions: RetryOptions = {
        ...getMailRetryOptionsFromEnv(process.env),
        ...options.retry,
      };
      if (!adapter) adapter = createMailAdapterFromEnv(process.env);
      const mailAdapter = adapter;
      const sendConcurrency = Math.max(
        1,
        Math.trunc(options.sendConcurrency ?? mailAdapter.sendConcurrency ?? 1),
      );

      const newEmails: NewEmailMessage[] = [];
      const newActivities: NewActivityLogEntry[] = [];
      const emailsSent: TickSentEmail[] = [];
      const emailsFailed: TickEmailFailure[] = [];
      const silenceFlagged: TickSilenceFlag[] = [];
      const silenceInvoiceIds: number[] = [];
      const clearResumeInvoiceIds: number[] = [];

      // ---------------------------------------------------------------------
      // 1 + 3. Chasing invoices: send due steps, then check for silence.
      // Invoices run with bounded concurrency; each invoice's own sends stay
      // strictly sequential so threading and failure ordering are correct.
      // ---------------------------------------------------------------------
      const chasing = allInvoices.filter(
        (invoice) =>
          invoice.status === "chasing" &&
          invoice.attentionReason === null &&
          invoice.chaseStartedAt !== null,
      );

      const outcomes = await mapWithConcurrency(
        chasing,
        sendConcurrency,
        (invoice) =>
          processChasingInvoice({
            invoice,
            history: historyByInvoice.get(invoice.id) ?? [],
            steps,
            finalStep,
            vNow,
            realNow,
            fromAddr,
            adapter: mailAdapter,
            retry: retryOptions,
          }),
      );

      for (const outcome of outcomes) {
        newEmails.push(...outcome.emails);
        emailsSent.push(...outcome.emailsSent);
        emailsFailed.push(...outcome.emailsFailed);
        newActivities.push(...outcome.activities);
        if (outcome.clearResume) clearResumeInvoiceIds.push(outcome.invoiceId);
        if (outcome.silence) {
          silenceInvoiceIds.push(outcome.invoiceId);
          silenceFlagged.push(outcome.silence.flag);
          newActivities.push(outcome.silence.activity);
        }
      }

      // ---------------------------------------------------------------------
      // 2. Active promises whose promised date (09:00 IST) has passed.
      // ---------------------------------------------------------------------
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

      // -------------------------------------------------------------------
      // Writes (all inside the same transaction + advisory lock).
      // -------------------------------------------------------------------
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
        emailsFailed,
        promisesFlagged,
        silenceFlagged,
        counts: {
          emailsSent: emailsSent.length,
          promisesFlagged: promisesFlagged.length,
          silenceFlagged: silenceFlagged.length,
        },
      };
    });
  } finally {
    // Only close a transport we created here; injected adapters are owned by
    // the caller (and may be reused across ticks in tests).
    if (!options.mailAdapter && adapter) {
      try {
        await adapter.close?.();
      } catch (error) {
        console.error("Failed to close mail adapter:", error);
      }
    }
  }
}
