import { getDb } from "@/db";
import { apiError, readJsonBody } from "@/lib/api";
import { SchedulerError } from "@/lib/errors";
import {
  getInboundTransport,
  ingestInboundMessage,
  parseSimReplyInput,
} from "@/lib/inbound";

export const runtime = "nodejs";

/**
 * Simulator inbound injection (Phase 4): accepts JSON fields
 * `{ from, to?, subject?, body, inReplyTo?, references?, messageId?, uid?, receivedAt? }`
 * or a raw RFC822 `raw`/`rawMessage`, then feeds the same ingest pipeline as IMAP.
 * Disabled when INBOUND_TRANSPORT=imap so production replies only come from the mailbox.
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
    const result = await ingestInboundMessage(getDb(), input);
    return Response.json({ ok: true, ...result });
  } catch (error) {
    return apiError(error);
  }
}
