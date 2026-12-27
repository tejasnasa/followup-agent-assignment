import { getDb } from "@/db";
import { apiError } from "@/lib/api";
import { getInboundTransport, pollImapInbox, type PollImapResult } from "@/lib/inbound";
import { runTick } from "@/lib/scheduler/tick";

export const runtime = "nodejs";

function inboundErrorResult(error: unknown): PollImapResult {
  return {
    status: "error",
    fetched: 0,
    ingested: 0,
    duplicates: 0,
    matched: 0,
    needsClassifier: 0,
    unmatched: 0,
    markedSeen: 0,
    fetchedUids: [],
    ingestedReplyIds: [],
    errors: [{ message: error instanceof Error ? error.message : String(error) }],
  };
}

/**
 * One idempotent scheduler pass. Safe to call from cron, heartbeat and buttons.
 * When INBOUND_TRANSPORT=imap, the same 10s heartbeat also runs one bounded
 * IMAP poll for unseen replies after the outbound tick.
 */
export async function POST() {
  try {
    const result = await runTick(getDb());

    let inbound: PollImapResult | undefined;
    if (result.status !== "busy") {
      try {
        if (getInboundTransport() === "imap") {
          inbound = await pollImapInbox(getDb());
        }
      } catch (error) {
        // Outbound tick already succeeded; report the IMAP problem alongside it.
        inbound = inboundErrorResult(error);
      }
    }

    return Response.json({
      ok: true,
      ...result,
      ...(inbound ? { inbound } : {}),
    });
  } catch (error) {
    return apiError(error);
  }
}
