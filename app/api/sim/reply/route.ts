import { getDb } from "@/db";
import { apiError, readJsonBody } from "@/lib/api";
import { SchedulerError } from "@/lib/errors";
import { ingestAndClassifyReply } from "@/lib/classify";
import { getInboundTransport, parseSimReplyInput } from "@/lib/inbound";

export const runtime = "nodejs";

/**
 * Simulator inbound injection (Phases 4–5): accepts JSON fields
 * `{ from, to?, subject?, body, inReplyTo?, references?, messageId?, uid?, receivedAt? }`
 * or a raw RFC822 `raw`/`rawMessage`, then feeds the same ingest + classify
 * pipeline as IMAP. Disabled when INBOUND_TRANSPORT=imap so production replies
 * only come from the mailbox.
 */
export async function POST(request: Request) {
  try {
    if (getInboundTransport() !== "sim") {
      throw new SchedulerError(
        "SIM_REPLY_DISABLED",
        "POST /api/sim/reply is only available when INBOUND_TRANSPORT=sim",
        403,
      );
    }
    const body = await readJsonBody(request);
    const input = await parseSimReplyInput(body);
    const result = await ingestAndClassifyReply(getDb(), input);
    return Response.json({ ok: true, ...result });
  } catch (error) {
    return apiError(error);
  }
}
