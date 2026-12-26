import { SchedulerError } from "./errors";

/** Turn any thrown error into a consistent JSON error response. */
export function apiError(error: unknown): Response {
  if (error instanceof SchedulerError) {
    return Response.json(
      { ok: false, error: { code: error.code, message: error.message } },
      { status: error.status },
    );
  }
  console.error("API error:", error);
  return Response.json(
    {
      ok: false,
      error: { code: "INTERNAL_ERROR", message: "Unexpected server error" },
    },
    { status: 500 },
  );
}

/** Parse an optional JSON object body; empty bodies become `{}`. */
export async function readJsonBody(
  request: Request,
): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SchedulerError("INVALID_JSON", "Request body must be valid JSON", 400);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SchedulerError("INVALID_BODY", "Request body must be a JSON object", 400);
  }
  return parsed as Record<string, unknown>;
}
