import { getDb } from "@/db";
import { classifyPendingReplies } from "@/lib/classify";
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
    classified: 0,
    needsReview: 0,
    markedSeen: 0,
    fetchedUids: [],
    ingestedReplyIds: [],
    errors: [{ message: error instanceof Error ? error.message : String(error) }],
  };
}

/**
 * One idempotent scheduler pass. Safe to call from cron, heartbeat and buttons.
 * When INBOUND_TRANSPORT=imap, the same 10s heartbeat also runs one bounded
 * IMAP poll for unseen replies after the outbound tick; newly ingested replies
 * are classified in the same pass (any older unclassified replies are picked
 * up by a bounded pending-classification sweep).
 */
export async function POST() {
  try {
    const db = getDb();
    const result = await runTick(db);

    let inbound: PollImapResult | undefined;
    let classification:
      | Awaited<ReturnType<typeof classifyPendingReplies>>
      | undefined;
    if (result.status !== "busy") {
      try {
        if (getInboundTransport() === "imap") {
          inbound = await pollImapInbox(db);
        }
      } catch (error) {
        // Outbound tick already succeeded; report the IMAP problem alongside it.
        inbound = inboundErrorResult(error);
      }
      try {
        const pending = await classifyPendingReplies(db, { limit: 10 });
        if (pending.processed > 0) classification = pending;
      } catch (error) {
        // Classification must not turn a good outbound tick into a failure.
        classification = {
          processed: 0,
          classified: 0,
          failed: 1,
          replyIds: [],
          classifications: [],
          errors: [
            {
              replyId: 0,
              message: error instanceof Error ? error.message : String(error),
            },
          ],
        };
      }
    }

    return Response.json({
      ok: true,
      ...result,
      ...(inbound ? { inbound } : {}),
      ...(classification ? { classification } : {}),
    });
  } catch (error) {
    return apiError(error);
  }
}
