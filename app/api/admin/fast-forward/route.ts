import { getDb } from "@/db";
import { apiError, readJsonBody } from "@/lib/api";
import { SchedulerError } from "@/lib/errors";
import { fastForwardBy, fastForwardTo } from "@/lib/scheduler/run";

export const runtime = "nodejs";

/**
 * Jump the virtual clock forward. Body: exactly one of
 *   { to: "<ISO virtual timestamp>" }   or   { seconds: <virtual seconds> }
 */
export async function POST(request: Request) {
  try {
    const body = await readJsonBody(request);
    const hasTo = body.to !== undefined;
    const hasSeconds = body.seconds !== undefined;
    if (hasTo === hasSeconds) {
      throw new SchedulerError(
        "INVALID_BODY",
        "Provide exactly one of `to` (ISO timestamp) or `seconds` (virtual seconds)",
        400,
      );
    }

    const db = getDb();
    let result;
    if (hasTo) {
      if (typeof body.to !== "string") {
        throw new SchedulerError(
          "INVALID_BODY",
          "`to` must be an ISO timestamp string",
          400,
        );
      }
      result = await fastForwardTo(db, body.to);
    } else {
      result = await fastForwardBy(db, body.seconds as number);
    }
    return Response.json({ ok: true, ...result });
  } catch (error) {
    return apiError(error);
  }
}
