"use server";

import { revalidatePath } from "next/cache";

import { getDb } from "@/db";
import {
  performWorkspaceAction,
  type WorkspaceActionInput,
  type WorkspaceActionResult,
} from "@/lib/workspace";

function revalidateWorkspace(): void {
  revalidatePath("/");
  revalidatePath("/workspace");
}

/**
 * Phase 6 workspace server action. Every call is logged as `human_action`
 * (actor = human) and returns the updated invoice/activity result.
 */
export async function performWorkspaceActionAction(
  input: WorkspaceActionInput,
): Promise<WorkspaceActionResult> {
  const result = await performWorkspaceAction(getDb(), input);
  revalidateWorkspace();
  return result;
}

/** FormData-friendly wrapper for workspace buttons/forms (Phase 7). */
export async function submitWorkspaceAction(
  formData: FormData,
): Promise<WorkspaceActionResult> {
  const invoiceId = Number(formData.get("invoiceId"));
  const action = String(formData.get("action") ?? "");
  const noteValue = formData.get("note");
  const userValue = formData.get("user");
  const result = await performWorkspaceAction(getDb(), {
    invoiceId,
    action: action as WorkspaceActionInput["action"],
    note: typeof noteValue === "string" ? noteValue : null,
    user: typeof userValue === "string" ? userValue : null,
  });
  revalidateWorkspace();
  return result;
}
