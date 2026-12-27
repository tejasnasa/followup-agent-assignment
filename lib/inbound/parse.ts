import { simpleParser } from "mailparser";

import type { InboundSource } from "../domain";
import {
  extractMessageIds,
  normalizeEmailAddress,
  normalizeMessageId,
} from "../message-id";
import type { InboundMessageInput } from "./types";

export interface ParsedInboundEmail extends InboundMessageInput {
  fromEmail: string;
  /** Parsed Date header (real send time), for diagnostics; business time is receivedAt. */
  date: Date | null;
}

function stripHtml(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Parse a raw RFC822 message fetched by the IMAP poller. Uses mailparser so
 * encoded headers, folded References lines, multipart bodies and quoted text
 * are handled consistently.
 */
export async function parseRawInboundEmail(
  raw: string | Buffer,
  meta: { uid?: number | null; source?: InboundSource } = {},
): Promise<ParsedInboundEmail> {
  const rawText = typeof raw === "string" ? raw : raw.toString("utf8");
  const parsed = await simpleParser(rawText);
  const fromValue = parsed.from?.value?.[0];
  const fromEmail = normalizeEmailAddress(fromValue?.address ?? parsed.from?.text ?? "");
  const fromAddr = parsed.from?.text?.trim() || fromValue?.address?.trim() || "unknown";
  const toValue = Array.isArray(parsed.to) ? parsed.to[0] : parsed.to;
  const toAddr = toValue?.text?.trim() || "";
  const subject = parsed.subject?.trim() ?? "";
  const body = (parsed.text ?? (parsed.html ? stripHtml(parsed.html) : "")).trim();
  const inReplyToIds = extractMessageIds(parsed.inReplyTo ?? null);
  const referenceIds = extractMessageIds(parsed.references ?? null);

  return {
    messageId: parsed.messageId?.trim() ? normalizeMessageId(parsed.messageId) : null,
    inReplyTo: inReplyToIds.length > 0 ? inReplyToIds.join(" ") : null,
    references: referenceIds.length > 0 ? referenceIds.join(" ") : null,
    from: fromAddr,
    fromEmail,
    to: toAddr || null,
    subject,
    body,
    rawMessage: rawText,
    uid: meta.uid ?? null,
    source: meta.source ?? "imap",
    date: parsed.date ?? null,
  };
}
