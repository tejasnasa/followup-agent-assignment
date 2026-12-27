import { and, eq } from "drizzle-orm";

import type { Database } from "../../db";
import {
  activityLog,
  invoices,
  promiseSchedule,
  runs,
  type Invoice,
} from "../../db/schema";
import { virtualNow as computeVirtualNow } from "../clock";
import type { AttentionReason, InvoiceStatus } from "../domain";
import { SchedulerError } from "../errors";
import { lockForAdmin } from "../scheduler/tx";

export const WORKSPACE_ACTIONS = [
  "confirm_says_paid",
  "not_received_says_paid",
  "resolve_dispute",
  "close_dispute",
  "resume_promise_date_passed",
  "close_promise_date_passed",
  "resume_no_reply",
  "close_no_reply",
] as const;
export type WorkspaceActionType = (typeof WORKSPACE_ACTIONS)[number];

export interface WorkspaceActionInput {
  invoiceId: number;
  action: WorkspaceActionType;
  /** Required for every `close_*` action. */
  note?: string | null;
  /** Display name recorded on the human_action entry. */
  user?: string | null;
}

export interface WorkspaceActionResult {
  invoiceId: number;
  invoiceNo: string;
  customerName: string;
  action: WorkspaceActionType;
  fromStatus: InvoiceStatus;
  toStatus: InvoiceStatus;
  fromAttentionReason: AttentionReason | null;
  toAttentionReason: AttentionReason | null;
  attachedAt: string | null;
  closedNote: string | null;
  resumeRequestedAt: string | null;
  activityId: number;
  summary: string;
  reason: string;
  virtualNow: string;
}

interface ActionDefinition {
  requiredAttention: AttentionReason;
  kind: "confirm" | "resume" | "close";
  label: string;
}

const ACTION_DEFINITIONS: Record<WorkspaceActionType, ActionDefinition> = {
  confirm_says_paid: {
    requiredAttention: "says_paid",
    kind: "confirm",
    label: "Confirm payment received",
  },
  not_received_says_paid: {
    requiredAttention: "says_paid",
    kind: "resume",
    label: "Mark payment not received and resume chasing",
  },
  resolve_dispute: {
    requiredAttention: "dispute",
    kind: "resume",
    label: "Resolve dispute and resume chasing",
  },
  close_dispute: {
    requiredAttention: "dispute",
    kind: "close",
    label: "Close disputed invoice",
  },
  resume_promise_date_passed: {
    requiredAttention: "promise_date_passed",
    kind: "resume",
    label: "Resume chasing after passed promise date",
  },
  close_promise_date_passed: {
    requiredAttention: "promise_date_passed",
    kind: "close",
    label: "Close invoice after passed promise date",
  },
  resume_no_reply: {
    requiredAttention: "no_reply",
    kind: "resume",
    label: "Resume chasing after no reply",
  },
  close_no_reply: {
    requiredAttention: "no_reply",
    kind: "close",
    label: "Close invoice after no reply",
  },
};

export function isWorkspaceAction(value: unknown): value is WorkspaceActionType {
  return (
    typeof value === "string" &&
    (WORKSPACE_ACTIONS as readonly string[]).includes(value)
  );
}

function normalizedNote(note: string | null | undefined): string | null {
  if (typeof note !== "string") return null;
  const trimmed = note.trim();
  return trimmed === "" ? null : trimmed;
}

function normalizedUser(user: string | null | undefined): string {
  return user?.trim() || "workspace user";
}

function describeActionSummary(
  action: WorkspaceActionType,
  invoice: Invoice,
  user: string,
  note: string | null,
): { summary: string; defaultReason: string } {
  switch (action) {
    case "confirm_says_paid":
      return {
        summary: `Payment confirmed by ${user}`,
        defaultReason: `Payment for ${invoice.invoiceNo} confirmed by ${user}; marked paid`,
      };
    case "not_received_says_paid":
      return {
        summary: `Payment not received for ${invoice.invoiceNo} \u2014 chasing resumed`,
        defaultReason: `Payment not received per ${user}; next unsent step queued immediately`,
      };
    case "resolve_dispute":
      return {
        summary: `Dispute resolved for ${invoice.invoiceNo} \u2014 chasing resumed`,
        defaultReason: `Dispute resolved by ${user}; next unsent step queued immediately`,
      };
    case "close_dispute":
      return {
        summary: `Dispute closed for ${invoice.invoiceNo}`,
        defaultReason: note ?? `Dispute closed by ${user}`,
      };
    case "resume_promise_date_passed":
      return {
        summary: `Promise-date item resumed for ${invoice.invoiceNo} \u2014 chasing resumed`,
        defaultReason: `Promise date passed; resumed by ${user}; next unsent step queued immediately`,
      };
    case "close_promise_date_passed":
      return {
        summary: `Promise-date item closed for ${invoice.invoiceNo}`,
        defaultReason: note ?? `Closed after passed promise date by ${user}`,
      };
    case "resume_no_reply":
      return {
        summary: `No-reply item resumed for ${invoice.invoiceNo} \u2014 chasing resumed`,
        defaultReason: `No reply; resumed by ${user}; next unsent step queued immediately`,
      };
    case "close_no_reply":
      return {
        summary: `No-reply item closed for ${invoice.invoiceNo}`,
        defaultReason: note ?? `Closed after no reply by ${user}`,
      };
  }
}

/**
 * Workspace server-action backend. Every valid action is one transaction,
 * serialized with ticks/admin operations, and always logs one `human_action`
 * activity entry with actor `human`.
 *
 * Resume actions clear the workspace attention and set `resume_requested_at`
 * to the current virtual instant: the next tick sends the next unsent playbook
 * step immediately (or, if every step was already sent, a fresh final notice
 * after the reissue delay).
 */
export async function performWorkspaceAction(
  db: Database,
  input: WorkspaceActionInput,
  options: { realNow?: Date } = {},
): Promise<WorkspaceActionResult> {
  const realNow = options.realNow ?? new Date();
  if (!isWorkspaceAction(input.action)) {
    throw new SchedulerError(
      "INVALID_WORKSPACE_ACTION",
      `action must be one of: ${WORKSPACE_ACTIONS.join(", ")}`,
      400,
    );
  }
  if (!Number.isInteger(input.invoiceId) || input.invoiceId <= 0) {
    throw new SchedulerError("INVALID_INVOICE_ID", "invoiceId must be a positive integer", 400);
  }
  const definition = ACTION_DEFINITIONS[input.action];
  const note = normalizedNote(input.note);
  if (definition.kind === "close" && !note) {
    throw new SchedulerError(
      "NOTE_REQUIRED",
      `A closing note is required for ${input.action}`,
      400,
    );
  }
  const user = normalizedUser(input.user);

  return db.transaction(async (tx) => {
    await lockForAdmin(tx);

    const [invoice] = await tx
      .select()
      .from(invoices)
      .where(eq(invoices.id, input.invoiceId))
      .limit(1);
    if (!invoice) {
      throw new SchedulerError(
        "INVOICE_NOT_FOUND",
        `Invoice ${input.invoiceId} was not found`,
        404,
      );
    }

    if (invoice.attentionReason !== definition.requiredAttention) {
      throw new SchedulerError(
        "INVALID_WORKSPACE_ACTION",
        `${input.action} requires attention_reason=${definition.requiredAttention}; ${invoice.invoiceNo} is ${
          invoice.attentionReason ? `in workspace as ${invoice.attentionReason}` : "not in the workspace"
        }`,
        409,
      );
    }

    const [activeRun] = await tx
      .select()
      .from(runs)
      .where(eq(runs.status, "active"))
      .limit(1);
    const vNow = activeRun
      ? computeVirtualNow(activeRun, realNow)
      : realNow;

    let toStatus: InvoiceStatus;
    const toAttentionReason: AttentionReason | null = null;
    const attachedAt: Date | null = null;
    let resumeRequestedAt: Date | null = null;
    let closedNote: string | null = invoice.closedNote ?? null;

    if (definition.kind === "confirm") {
      toStatus = "paid";
      closedNote = null;
    } else if (definition.kind === "close") {
      toStatus = "closed";
      closedNote = note;
    } else {
      toStatus = "chasing";
      resumeRequestedAt = vNow;
      closedNote = null;
    }

    const [updated] = await tx
      .update(invoices)
      .set({
        status: toStatus,
        attentionReason: toAttentionReason,
        attachedAt,
        resumeRequestedAt,
        closedNote,
      })
      .where(eq(invoices.id, invoice.id))
      .returning();

    // A human action resolves any live promise check for this invoice.
    await tx
      .update(promiseSchedule)
      .set({ state: "met" })
      .where(
        and(
          eq(promiseSchedule.invoiceId, invoice.id),
          eq(promiseSchedule.state, "active"),
        ),
      );

    const { summary, defaultReason } = describeActionSummary(
      input.action,
      invoice,
      user,
      note,
    );
    const reason =
      definition.kind === "close"
        ? (note as string)
        : note ?? defaultReason;

    const [activity] = await tx
      .insert(activityLog)
      .values({
        virtualTs: vNow,
        realTs: realNow,
        invoiceId: invoice.id,
        actor: "human",
        eventType: "human_action",
        summary,
        reason,
        metadataJson: {
          action: input.action,
          user,
          invoiceNo: invoice.invoiceNo,
          customerName: invoice.customerName,
          fromStatus: invoice.status,
          toStatus,
          fromAttentionReason: invoice.attentionReason,
          toAttentionReason,
          note,
          closedNote,
          resumeRequestedAt: resumeRequestedAt?.toISOString() ?? null,
          virtualNow: vNow.toISOString(),
        },
      })
      .returning({ id: activityLog.id });

    return {
      invoiceId: updated.id,
      invoiceNo: updated.invoiceNo,
      customerName: updated.customerName,
      action: input.action,
      fromStatus: invoice.status,
      toStatus: updated.status,
      fromAttentionReason: invoice.attentionReason,
      toAttentionReason: updated.attentionReason,
      attachedAt: updated.attachedAt?.toISOString() ?? null,
      closedNote: updated.closedNote,
      resumeRequestedAt: updated.resumeRequestedAt?.toISOString() ?? null,
      activityId: activity?.id ?? 0,
      summary,
      reason,
      virtualNow: vNow.toISOString(),
    };
  });
}

export async function confirmSaysPaid(
  db: Database,
  input: { invoiceId: number; user?: string | null },
  options: { realNow?: Date } = {},
): Promise<WorkspaceActionResult> {
  return performWorkspaceAction(
    db,
    { ...input, action: "confirm_says_paid" },
    options,
  );
}

export async function markSaysPaidNotReceived(
  db: Database,
  input: { invoiceId: number; user?: string | null; note?: string | null },
  options: { realNow?: Date } = {},
): Promise<WorkspaceActionResult> {
  return performWorkspaceAction(
    db,
    { ...input, action: "not_received_says_paid" },
    options,
  );
}

export async function resolveDispute(
  db: Database,
  input: { invoiceId: number; user?: string | null; note?: string | null },
  options: { realNow?: Date } = {},
): Promise<WorkspaceActionResult> {
  return performWorkspaceAction(
    db,
    { ...input, action: "resolve_dispute" },
    options,
  );
}

export async function closeDispute(
  db: Database,
  input: { invoiceId: number; note: string; user?: string | null },
  options: { realNow?: Date } = {},
): Promise<WorkspaceActionResult> {
  return performWorkspaceAction(
    db,
    { ...input, action: "close_dispute" },
    options,
  );
}

export async function resumePromiseDatePassed(
  db: Database,
  input: { invoiceId: number; user?: string | null; note?: string | null },
  options: { realNow?: Date } = {},
): Promise<WorkspaceActionResult> {
  return performWorkspaceAction(
    db,
    { ...input, action: "resume_promise_date_passed" },
    options,
  );
}

export async function closePromiseDatePassed(
  db: Database,
  input: { invoiceId: number; note: string; user?: string | null },
  options: { realNow?: Date } = {},
): Promise<WorkspaceActionResult> {
  return performWorkspaceAction(
    db,
    { ...input, action: "close_promise_date_passed" },
    options,
  );
}

export async function resumeNoReply(
  db: Database,
  input: { invoiceId: number; user?: string | null; note?: string | null },
  options: { realNow?: Date } = {},
): Promise<WorkspaceActionResult> {
  return performWorkspaceAction(
    db,
    { ...input, action: "resume_no_reply" },
    options,
  );
}

export async function closeNoReply(
  db: Database,
  input: { invoiceId: number; note: string; user?: string | null },
  options: { realNow?: Date } = {},
): Promise<WorkspaceActionResult> {
  return performWorkspaceAction(
    db,
    { ...input, action: "close_no_reply" },
    options,
  );
}
