import { getDb } from "@/db";
import { apiError, readJsonBody } from "@/lib/api";
import { changeTimeScale } from "@/lib/scheduler/run";

export const runtime = "nodejs";

/** Change speed without moving the virtual clock. Body: { timeScale: number }. */
export async function POST(request: Request) {
  try {
    const body = await readJsonBody(request);
    const result = await changeTimeScale(getDb(), body.timeScale as number);
    return Response.json({ ok: true, ...result });
  } catch (error) {
    return apiError(error);
  }
}
