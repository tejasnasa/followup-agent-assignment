import { asc, count, desc, eq, inArray, isNotNull, max } from "drizzle-orm";

import type { Database } from "../../db";
import {
  activityLog,
  emailMessages,
  invoices,
  playbookSteps,
  promiseSchedule,
  type ActivityLogEntry,
} from "../../db/schema";
import { DAY_MS, virtualNow as computeVirtualNow } from "../clock";
import type {
  AttentionReason,
  InvoiceStatus,
} from "../domain";
import { getActiveRun } from "../scheduler/run";
import {
  listInboundReplies,
  type InboundReplyCounts,
  type InboundReplyRow,
} from "./inbound";
import { computeNextStep, type NextStepPlan } from "./next-step";
import {
  listAttentionItems,
  type AttentionItem,
  type AttentionPromiseSnapshot,
} from "./queries";

export interface LastActivitySnapshot {
  id: number;
  virtualTs: string;
  actor: string;
  eventType: string;
  summary: string;
  reason: string;
}

export interface InvoiceRowSnapshot {
  invoiceId: number;
  invoiceNo: string;
  customerName: string;
  contactName: string;
  contactEmail: string;
  amountInr: number;
  invoiceDate: string;
  dueDate: string;
  status: InvoiceStatus;
  attentionReason: AttentionReason | null;
  chaseStartedAt: string | null;
  attachedAt: string | null;
  resumeRequestedAt: string | null;
  closedNote: string | null;
  /** Resolved next scheduler event (playbook step, promise check, no-reply check). */
  nextStep: (Omit<NextStepPlan, "dueAt"> & { dueAt: string }) | null;
  promise: AttentionPromiseSnapshot | null;
  lastActivity: LastActivitySnapshot | null;
}

export interface ActivityFeedItem {
  id: number;
  virtualTs: string;
  realTs: string;
  actor: string;
  eventType: string;
  summary: string;
  reason: string;
  previewUrl: string | null;
  invoiceId: number | null;
  invoiceNo: string | null;
  customerName: string | null;
}

export interface WorkspaceRunSnapshot {
  id: number;
  timeScale: number;
  startedAtReal: string;
  virtualNow: string;
  virtualDay: number;
}

export interface WorkspaceDashboardData {
  realNow: string;
  /** Effective business clock: active run's virtual now, otherwise real now. */
  now: string;
  activeRun: WorkspaceRunSnapshot | null;
  statusCounts: Record<InvoiceStatus, number>;
  invoiceCount: number;
  customerCount: number;
  attentionCount: number;
  activityCount: number;
  steps: { step: number; name: string; day: number; subject: string }[];
  attentionItems: AttentionItem[];
  invoices: InvoiceRowSnapshot[];
  activity: ActivityFeedItem[];
  /** Inbound replies newest first, including unmatched / needs-review ones. */
  inboundReplies: InboundReplyRow[];
  inboundCounts: InboundReplyCounts;
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

function previewUrlFrom(metadata: unknown): string | null {
  const meta = recordOf(metadata);
  return typeof meta.previewUrl === "string" && meta.previewUrl.trim() !== ""
    ? meta.previewUrl.trim()
    : null;
}

function toActivityFeedItem(
  row: Pick<
    ActivityLogEntry,
    | "id"
    | "virtualTs"
    | "realTs"
    | "actor"
    | "eventType"
    | "summary"
    | "reason"
    | "metadataJson"
  >,
  invoiceId: number | null,
  invoiceNo: string | null,
  customerName: string | null,
): ActivityFeedItem {
  return {
    id: row.id,
    virtualTs: row.virtualTs.toISOString(),
    realTs: row.realTs.toISOString(),
    actor: row.actor,
    eventType: row.eventType,
    summary: row.summary,
    reason: row.reason ?? "",
    previewUrl: previewUrlFrom(row.metadataJson),
    invoiceId,
    invoiceNo,
    customerName,
  };
}

/** Reverse-chronological activity feed, newest first. */
export async function listActivityFeed(
  db: Database,
  options: { limit?: number } = {},
): Promise<{ items: ActivityFeedItem[]; total: number }> {
  const limit = Math.max(1, Math.min(1000, options.limit ?? 500));
  const [rows, totalRows] = await Promise.all([
    db
      .select({
        id: activityLog.id,
        virtualTs: activityLog.virtualTs,
        realTs: activityLog.realTs,
        actor: activityLog.actor,
        eventType: activityLog.eventType,
        summary: activityLog.summary,
        reason: activityLog.reason,
        metadataJson: activityLog.metadataJson,
        invoiceId: activityLog.invoiceId,
        invoiceNo: invoices.invoiceNo,
        customerName: invoices.customerName,
      })
      .from(activityLog)
      .leftJoin(invoices, eq(activityLog.invoiceId, invoices.id))
      .orderBy(desc(activityLog.id))
      .limit(limit),
    db.select({ value: count() }).from(activityLog),
  ]);
  return {
    items: rows.map((row) =>
      toActivityFeedItem(
        row,
        row.invoiceId,
        row.invoiceNo,
        row.customerName,
      ),
    ),
    total: Number(totalRows[0]?.value ?? 0),
  };
}

/** All 43 invoices with current status, promise, next scheduled event and last activity. */
export async function listInvoiceRows(
  db: Database,
  options: { virtualNow: Date; realNow?: Date },
): Promise<InvoiceRowSnapshot[]> {
  const virtualNow = options.virtualNow;
  const [invoiceRows, stepRows, outboundRows, scheduleRows] = await Promise.all([
    db.select().from(invoices).orderBy(asc(invoices.invoiceNo), asc(invoices.id)),
    db
      .select({
        step: playbookSteps.step,
        name: playbookSteps.name,
        day: playbookSteps.day,
        subject: playbookSteps.subject,
      })
      .from(playbookSteps)
      .orderBy(asc(playbookSteps.step), asc(playbookSteps.day)),
    db
      .select({
        invoiceId: emailMessages.invoiceId,
        stepNo: emailMessages.stepNo,
        sentAt: emailMessages.sentAt,
      })
      .from(emailMessages)
      .where(eq(emailMessages.direction, "out"))
      .orderBy(asc(emailMessages.id)),
    db.select().from(promiseSchedule).orderBy(asc(promiseSchedule.id)),
  ]);

  const historyByInvoice = new Map<
    number,
    { stepNo: number | null; sentAt: Date | null }[]
  >();
  for (const row of outboundRows) {
    if (row.invoiceId === null) continue;
    const list = historyByInvoice.get(row.invoiceId) ?? [];
    list.push({ stepNo: row.stepNo, sentAt: row.sentAt });
    historyByInvoice.set(row.invoiceId, list);
  }

  const promiseByInvoice = new Map<number, AttentionPromiseSnapshot>();
  for (const schedule of scheduleRows) {
    if (schedule.state === "met") continue;
    promiseByInvoice.set(schedule.invoiceId, {
      scheduleId: schedule.id,
      promisedDate: schedule.promisedDate,
      promisedAmountInr: schedule.promisedAmountInr,
      alertAt: schedule.alertAt.toISOString(),
      state: schedule.state,
    });
  }

  // Latest activity row per invoice via one grouped max-id lookup.
  const maxRows = await db
    .select({ invoiceId: activityLog.invoiceId, maxId: max(activityLog.id) })
    .from(activityLog)
    .where(isNotNull(activityLog.invoiceId))
    .groupBy(activityLog.invoiceId);
  const lastIds = maxRows
    .map((row) => Number(row.maxId))
    .filter((id) => Number.isFinite(id));
  const lastRows =
    lastIds.length > 0
      ? await db
          .select({
            id: activityLog.id,
            invoiceId: activityLog.invoiceId,
            virtualTs: activityLog.virtualTs,
            actor: activityLog.actor,
            eventType: activityLog.eventType,
            summary: activityLog.summary,
            reason: activityLog.reason,
          })
          .from(activityLog)
          .where(inArray(activityLog.id, lastIds))
      : [];
  const lastByInvoice = new Map<number, LastActivitySnapshot>();
  for (const row of lastRows) {
    if (row.invoiceId === null) continue;
    lastByInvoice.set(row.invoiceId, {
      id: row.id,
      virtualTs: row.virtualTs.toISOString(),
      actor: row.actor,
      eventType: row.eventType,
      summary: row.summary,
      reason: row.reason ?? "",
    });
  }

  return invoiceRows.map((invoice) => {
    const promise = promiseByInvoice.get(invoice.id) ?? null;
    const next = computeNextStep({
      invoice: {
        status: invoice.status,
        attentionReason: invoice.attentionReason,
        chaseStartedAt: invoice.chaseStartedAt,
        resumeRequestedAt: invoice.resumeRequestedAt,
      },
      history: historyByInvoice.get(invoice.id) ?? [],
      steps: stepRows,
      promiseAlertAt:
        invoice.status === "promised" && promise
          ? new Date(promise.alertAt)
          : null,
      virtualNow,
    });
    return {
      invoiceId: invoice.id,
      invoiceNo: invoice.invoiceNo,
      customerName: invoice.customerName,
      contactName: invoice.contactName,
      contactEmail: invoice.contactEmail,
      amountInr: invoice.amountInr,
      invoiceDate: invoice.invoiceDate,
      dueDate: invoice.dueDate,
      status: invoice.status,
      attentionReason: invoice.attentionReason,
      chaseStartedAt: invoice.chaseStartedAt?.toISOString() ?? null,
      attachedAt: invoice.attachedAt?.toISOString() ?? null,
      resumeRequestedAt: invoice.resumeRequestedAt?.toISOString() ?? null,
      closedNote: invoice.closedNote,
      nextStep: next ? { ...next, dueAt: next.dueAt.toISOString() } : null,
      promise,
      lastActivity: lastByInvoice.get(invoice.id) ?? null,
    };
  });
}

/**
 * Everything the three workspace views need for one render. Uses the active
 * run's virtual clock when present (otherwise real time) for time-in-queue and
 * next-step/overdue calculations.
 */
export async function getWorkspaceDashboard(
  db: Database,
  options: { realNow?: Date } = {},
): Promise<WorkspaceDashboardData> {
  const realNow = options.realNow ?? new Date();
  const activeRun = await getActiveRun(db);
  const vNow = activeRun ? computeVirtualNow(activeRun, realNow) : realNow;

  const [
    attentionItems,
    invoiceRows,
    activityFeed,
    inbound,
    stepRows,
    activityTotal,
  ] = await Promise.all([
    listAttentionItems(db),
    listInvoiceRows(db, { virtualNow: vNow, realNow }),
    listActivityFeed(db, { limit: 500 }),
    listInboundReplies(db, { limit: 500 }),
    db
      .select({
        step: playbookSteps.step,
        name: playbookSteps.name,
        day: playbookSteps.day,
        subject: playbookSteps.subject,
      })
      .from(playbookSteps)
      .orderBy(asc(playbookSteps.step), asc(playbookSteps.day)),
    db.select({ value: count() }).from(activityLog),
  ]);

  const statusCounts: Record<InvoiceStatus, number> = {
    new: 0,
    chasing: 0,
    promised: 0,
    disputed: 0,
    waiting_confirmation: 0,
    paid: 0,
    closed: 0,
  };
  const customers = new Set<string>();
  for (const invoice of invoiceRows) {
    statusCounts[invoice.status] += 1;
    customers.add(invoice.customerName);
  }

  const activeRunSnapshot: WorkspaceRunSnapshot | null = activeRun
    ? {
        id: activeRun.id,
        timeScale: activeRun.timeScale,
        startedAtReal: activeRun.startedAtReal.toISOString(),
        virtualNow: vNow.toISOString(),
        virtualDay:
          (vNow.getTime() - activeRun.startedAtReal.getTime()) / DAY_MS,
      }
    : null;

  return {
    realNow: realNow.toISOString(),
    now: vNow.toISOString(),
    activeRun: activeRunSnapshot,
    statusCounts,
    invoiceCount: invoiceRows.length,
    customerCount: customers.size,
    attentionCount: attentionItems.length,
    activityCount: Number(activityTotal[0]?.value ?? activityFeed.total),
    steps: stepRows,
    attentionItems,
    invoices: invoiceRows,
    activity: activityFeed.items,
    inboundReplies: inbound.items,
    inboundCounts: inbound.counts,
  };
}
