import { getDb } from "@/db";
import { apiError } from "@/lib/api";
import { runTick } from "@/lib/scheduler/tick";

export const runtime = "nodejs";

/** One idempotent scheduler pass. Safe to call from cron, heartbeat and buttons. */
export async function POST() {
  try {
    const result = await runTick(getDb());
    return Response.json({ ok: true, ...result });
  } catch (error) {
    return apiError(error);
  }
}
