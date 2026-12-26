import { getDb } from "@/db";
import { apiError } from "@/lib/api";
import { resetRun } from "@/lib/scheduler/run";

export const runtime = "nodejs";

/** Stop the active run, wipe email/activity state and put all invoices back to NEW. */
export async function POST() {
  try {
    const result = await resetRun(getDb());
    return Response.json({ ok: true, ...result });
  } catch (error) {
    return apiError(error);
  }
}
