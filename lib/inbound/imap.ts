import { ImapFlow } from "imapflow";

import type { Database } from "../../db";
import { ingestAndClassifyReply } from "../classify/pipeline";
import { getImapConfigFromEnv, type ImapConfig } from "./config";
import { parseRawInboundEmail } from "./parse";

export interface FetchedImapMessage {
  uid: number;
  source: Buffer | string;
}

/** Narrow seam so tests can drive the poller without a live IMAP server. */
export interface ImapInboxFetcher {
  fetchUnseen(): Promise<FetchedImapMessage[]>;
  markSeen(uids: number[]): Promise<void>;
  close(): Promise<void>;
}

export type ImapFetcherFactory = (
  config: ImapConfig,
) => ImapInboxFetcher | Promise<ImapInboxFetcher>;

export interface PollImapOptions {
  env?: Record<string, string | undefined>;
  realNow?: Date;
  /** Explicit business timestamp for tests. */
  receivedAt?: Date | string;
  fetcherFactory?: ImapFetcherFactory;
  /** Injectable Phase 5 classifier for tests. */
  classifier?: import("../classify/types").ReplyClassifier;
  /** Set false to ingest/match only. */
  classify?: boolean;
}

export interface PollImapResult {
  status: "ok" | "disabled" | "error";
  fetched: number;
  ingested: number;
  duplicates: number;
  matched: number;
  needsClassifier: number;
  unmatched: number;
  classified: number;
  needsReview: number;
  markedSeen: number;
  fetchedUids: number[];
  ingestedReplyIds: number[];
  errors: { uid?: number; message: string }[];
}

function emptyPollResult(status: PollImapResult["status"]): PollImapResult {
  return {
    status,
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
    errors: [],
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Real IMAP fetcher using imapflow; only `\Seen`-unset messages are fetched. */
export class ImapFlowInboxFetcher implements ImapInboxFetcher {
  private readonly client: ImapFlow;
  private connected = false;

  constructor(private readonly config: ImapConfig) {
    this.client = new ImapFlow({
      host: config.host,
      port: config.port,
      secure: config.secure,
      auth: { user: config.user, pass: config.pass },
      logger: false,
      // Keep a hung server from blocking the shared tick for minutes.
      socketTimeout: 30_000,
      greetingTimeout: 15_000,
    });
  }

  private async ensureConnected(): Promise<void> {
    if (this.connected) return;
    await this.client.connect();
    this.connected = true;
  }

  async fetchUnseen(): Promise<FetchedImapMessage[]> {
    await this.ensureConnected();
    const lock = await this.client.getMailboxLock(this.config.mailbox);
    try {
      const uids = await this.client.search({ seen: false }, { uid: true });
      if (!Array.isArray(uids) || uids.length === 0) return [];

      const messages: FetchedImapMessage[] = [];
      for await (const message of this.client.fetch(
        uids,
        { uid: true, source: true },
        { uid: true },
      )) {
        if (typeof message.uid === "number" && message.source) {
          messages.push({ uid: message.uid, source: message.source });
        }
      }
      return messages.sort((a, b) => a.uid - b.uid);
    } finally {
      lock.release();
    }
  }

  async markSeen(uids: number[]): Promise<void> {
    if (uids.length === 0) return;
    await this.ensureConnected();
    const lock = await this.client.getMailboxLock(this.config.mailbox);
    try {
      await this.client.messageFlagsAdd(uids, ["\\Seen"], { uid: true });
    } finally {
      lock.release();
    }
  }

  async close(): Promise<void> {
    if (!this.connected) return;
    this.connected = false;
    try {
      await this.client.logout();
    } catch {
      // A failed logout must not mask the poll result.
    }
  }
}

function defaultFetcherFactory(config: ImapConfig): ImapInboxFetcher {
  return new ImapFlowInboxFetcher(config);
}

/**
 * One bounded IMAP poll pass. Fetches unseen messages, parses each raw source,
 * feeds the shared ingest pipeline (raw message + UID stored for dedupe), and
 * marks successfully ingested messages `\Seen`. If a crash happens between
 * ingest and markSeen, the next poll sees the message again and the Message-ID /
 * source+UID dedupe makes it a no-op.
 *
 * Returns `status: "disabled"` when INBOUND_TRANSPORT is not `imap`.
 */
export async function pollImapInbox(
  db: Database,
  options: PollImapOptions = {},
): Promise<PollImapResult> {
  const env = options.env ?? process.env;
  const config = getImapConfigFromEnv(env);
  if (!config) return emptyPollResult("disabled");

  const result = emptyPollResult("ok");
  const realNow = options.realNow ?? new Date();
  const factory = options.fetcherFactory ?? defaultFetcherFactory;
  let fetcher: ImapInboxFetcher;

  try {
    fetcher = await factory(config);
  } catch (error) {
    result.status = "error";
    result.errors.push({ message: `Could not create IMAP fetcher: ${errorMessage(error)}` });
    return result;
  }

  try {
    const fetched = await fetcher.fetchUnseen();
    result.fetched = fetched.length;
    result.fetchedUids = fetched.map((message) => message.uid);

    const seenUids: number[] = [];
    for (const message of fetched) {
      try {
        const parsed = await parseRawInboundEmail(message.source, {
          uid: message.uid,
          source: "imap",
        });
        const ingested = await ingestAndClassifyReply(db, parsed, {
          realNow,
          receivedAt: options.receivedAt,
          classifier: options.classifier,
          classify: options.classify,
        });
        seenUids.push(message.uid);
        if (ingested.status === "duplicate") {
          result.duplicates += 1;
        } else {
          result.ingested += 1;
          if (ingested.replyId !== null) result.ingestedReplyIds.push(ingested.replyId);
          if (ingested.matchStatus === "matched") result.matched += 1;
          else if (ingested.matchStatus === "needs_classifier") result.needsClassifier += 1;
          else if (ingested.matchStatus === "unmatched") result.unmatched += 1;
        }
        if (ingested.classification?.created) {
          result.classified += 1;
          if (ingested.classification.classification.needsReview) result.needsReview += 1;
        }
      } catch (error) {
        result.errors.push({ uid: message.uid, message: errorMessage(error) });
      }
    }

    if (seenUids.length > 0) {
      try {
        await fetcher.markSeen(seenUids);
        result.markedSeen = seenUids.length;
      } catch (error) {
        result.errors.push({ message: `Could not mark messages seen: ${errorMessage(error)}` });
      }
    }
  } catch (error) {
    result.status = "error";
    result.errors.push({ message: errorMessage(error) });
  } finally {
    try {
      await fetcher.close();
    } catch {
      // ignore close failures
    }
  }

  return result;
}
