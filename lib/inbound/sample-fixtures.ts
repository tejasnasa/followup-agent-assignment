import { extractInvoiceNumbers } from "../message-id";
import { buildMessageId } from "../template";
import type { InboundMessageInput } from "./types";

export interface SampleReplyFixture {
  number: number;
  customerName: string;
  invoiceNos: string[];
  body: string;
}

export interface BuildSampleReplyOptions {
  /** Seeded invoice rows (or plan invoices) used to look up contact emails/names. */
  invoices: readonly {
    invoiceNo: string;
    customerName: string;
    contactName?: string;
    contactEmail: string;
  }[];
  /** Set false to simulate clients that strip In-Reply-To/References. */
  includeThread?: boolean;
  /** Outbound playbook step whose Message-IDs the reply is threaded to. */
  threadStepNo?: number;
  /** Override the sender address (defaults to planted fixture rules). */
  fromEmail?: string;
}

/**
 * Parse `data/sample_replies.md`:
 *
 *   1. **Sharma Traders, INV-101**
 *      > Hi, we will release ...
 *
 * The bold metadata lists customer + expected invoice number(s); the quoted
 * line(s) are the fixture reply text.
 */
export function parseSampleReplies(markdown: string): SampleReplyFixture[] {
  const lines = markdown.split(/\r?\n/);
  const fixtures: SampleReplyFixture[] = [];
  let current:
    | { number: number; meta: string; bodyLines: string[] }
    | null = null;

  const flush = () => {
    if (!current) return;
    const body = current.bodyLines.join("\n").trim();
    const comma = current.meta.indexOf(",");
    if (comma === -1) {
      throw new Error(`sample_replies.md #${current.number}: metadata needs customer + invoice number(s)`);
    }
    const customerName = current.meta.slice(0, comma).trim();
    const invoiceNos = extractInvoiceNumbers(current.meta.slice(comma + 1));
    if (!customerName || invoiceNos.length === 0) {
      throw new Error(`sample_replies.md #${current.number}: metadata needs customer + invoice number(s)`);
    }
    if (!body) {
      throw new Error(`sample_replies.md #${current.number}: missing quoted reply body`);
    }
    fixtures.push({ number: current.number, customerName, invoiceNos, body });
    current = null;
  };

  for (const line of lines) {
    const start = /^(\d+)\.\s+\*\*(.+?)\*\*\s*$/.exec(line);
    if (start) {
      flush();
      current = { number: Number(start[1]), meta: start[2].trim(), bodyLines: [] };
      continue;
    }
    if (!current) continue;
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      current.bodyLines.push(quote[1]);
      continue;
    }
    if (line.trim() === "") continue;
    // Any other non-quote content ends the current fixture.
    flush();
  }
  flush();
  return fixtures;
}

export const SAMPLE_UNKNOWN_SENDER_NUMBERS = [15] as const;
export const SAMPLE_NEW_AP_ADDRESS = "payables@new-ap.saikrishnatex.test";

/**
 * Build a realistic simulator inbound message for a sample reply fixture.
 * Every expected invoice's step-1 outbound Message-ID is placed in References
 * (and the first in In-Reply-To), so single- and multi-invoice replies follow
 * the same threading path a mail client would produce.
 *
 * Fixture #15 is the "new AP email" case: its sender is deliberately an
 * address with no invoice on file, and the thread headers (or Re: subject)
 * carry the match without changing the customer's contact email.
 */
export function buildSampleReplyMessage(
  fixture: SampleReplyFixture,
  options: BuildSampleReplyOptions,
): InboundMessageInput & { fromEmail: string } {
  const expected = fixture.invoiceNos.map((invoiceNo) => {
    const invoice = options.invoices.find((row) => row.invoiceNo === invoiceNo);
    if (!invoice) {
      throw new Error(`sample_replies.md #${fixture.number}: ${invoiceNo} is not in seeded invoices`);
    }
    return invoice;
  });
  const first = expected[0];
  const stepNo = options.threadStepNo ?? 1;
  const threadIds = expected.map((invoice) => buildMessageId(invoice.invoiceNo, stepNo));
  const includeThread = options.includeThread ?? true;
  const defaultUnknown = (SAMPLE_UNKNOWN_SENDER_NUMBERS as readonly number[]).includes(
    fixture.number,
  );
  const fromEmail =
    options.fromEmail ?? (defaultUnknown ? SAMPLE_NEW_AP_ADDRESS : first.contactEmail);
  const unknownSender = !expected.some(
    (invoice) => invoice.contactEmail.trim().toLowerCase() === fromEmail.trim().toLowerCase(),
  );
  const displayName = unknownSender ? "New AP Desk" : (first.contactName ?? fixture.customerName);

  return {
    messageId: `<sample-${String(fixture.number).padStart(2, "0")}@inbound.followup.test>`,
    from: `${displayName} <${fromEmail}>`,
    fromEmail,
    to: "Accounts Receivable <accounts@followup.agent>",
    subject: `Re: Payment reminder: ${first.invoiceNo}`,
    body: fixture.body,
    inReplyTo: includeThread ? threadIds[0] : null,
    references: includeThread ? threadIds.join(" ") : null,
    uid: 10_000 + fixture.number,
    source: "sim",
  };
}
