import { getDb } from "@/db";
import { apiError, readJsonBody } from "@/lib/api";
import { startRun } from "@/lib/scheduler/run";

export const runtime = "nodejs";

/** Start a run. Idempotent while a run is active. Body: optional { timeScale }. */
export async function POST(request: Request) {
  try {
    const body = await readJsonBody(request);
    const result = await startRun(getDb(), {
      timeScale: body.timeScale as number | undefined,
    });
    return Response.json({ ok: true, ...result });
  } catch (error) {
    return apiError(error);
  }
}
