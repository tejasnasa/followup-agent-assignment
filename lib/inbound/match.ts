import type { InvoiceStatus, MatchBasis, ReplyMatchStatus } from "../domain";
import {
  extractInvoiceNumbers,
  extractMessageIds,
  extractQuotedText,
  normalizeEmailAddress,
  normalizeMessageId,
} from "../message-id";

/** Minimal invoice shape needed for matching (DB-free, unit-testable). */
export interface MatchInvoice {
  id: number;
  invoiceNo: string;
  customerName: string;
  contactEmail: string;
  status: InvoiceStatus;
}

/** Outbound mail we have sent, used for In-Reply-To / References matching. */
export interface MatchOutboundMessage {
  messageId: string;
  invoiceId: number;
}

export interface MatchInput {
  from: string;
  subject: string;
  body: string;
  inReplyTo?: string | string[] | null;
  references?: string | string[] | null;
}

export interface MatchContext {
  invoices: readonly MatchInvoice[];
  outboundMessages: readonly MatchOutboundMessage[];
}

export interface MatchedInvoice {
  invoiceId: number;
  invoiceNo: string;
  customerName: string;
  basis: MatchBasis;
}

export interface MatchResult {
  status: ReplyMatchStatus;
  /** Basis for the decision as a whole (null when unmatched). */
  basis: MatchBasis | null;
  /** Decisive invoice links when `status === "matched"`. */
  matches: MatchedInvoice[];
  /** Candidate invoice links when `status === "needs_classifier"`. */
  candidates: MatchedInvoice[];
  reason: string;
  mentionedInvoiceNos: string[];
  senderEmail: string;
  senderKnown: boolean;
  /** Header Message-IDs we recognised as belonging to an outbound invoice mail. */
  threadMessageIds: string[];
}

/** Invoice statuses that are still live for reply-matching purposes. */
export function isOpenInvoiceStatus(status: InvoiceStatus): boolean {
  return status !== "paid" && status !== "closed";
}

function dedupeByInvoice(items: MatchedInvoice[]): MatchedInvoice[] {
  const seen = new Set<number>();
  return items.filter((item) => {
    if (seen.has(item.invoiceId)) return false;
    seen.add(item.invoiceId);
    return true;
  });
}

function describeInvoices(items: readonly MatchedInvoice[]): string {
  return items.map((item) => item.invoiceNo).join(", ");
}

/**
 * Deterministic Phase 4 matching, in the plan's strict priority order:
 *
 *   1. In-Reply-To / References -> invoice(s) of the outbound mail.
 *   2. INV-\d+ in subject/body -> must exist and belong to the sender's customer
 *      (an unknown sender may only rely on a Re:/Fwd: subject or quoted text).
 *   3. Sender address -> customer's invoices; exactly one open invoice matches
 *      directly, several open invoices become candidates for the classifier.
 *   4. Anything else is unmatched (safe default: surface for a human).
 */
export function matchInboundEmail(input: MatchInput, context: MatchContext): MatchResult {
  const senderEmail = normalizeEmailAddress(input.from);
  const senderInvoices = senderEmail
    ? context.invoices.filter(
        (invoice) => normalizeEmailAddress(invoice.contactEmail) === senderEmail,
      )
    : [];
  const senderKnown = senderInvoices.length > 0;
  const senderCustomerNames = new Set(senderInvoices.map((invoice) => invoice.customerName));

  const invoiceById = new Map(context.invoices.map((invoice) => [invoice.id, invoice]));
  const invoiceByNo = new Map(
    context.invoices.map((invoice) => [invoice.invoiceNo.toUpperCase(), invoice]),
  );

  const base = {
    mentionedInvoiceNos: [] as string[],
    senderEmail,
    senderKnown,
    threadMessageIds: [] as string[],
  };

  // Collected up-front so thread-matched metadata still shows any numbers the
  // customer typed, even though priority 1 decides the link.
  const subjectNumbers = extractInvoiceNumbers(input.subject);
  const bodyNumbers = extractInvoiceNumbers(input.body);
  const mentionedInvoiceNos = [...new Set([...subjectNumbers, ...bodyNumbers])];
  const mentionedText = mentionedInvoiceNos.join(", ");

  // ---- 1. Threading headers -------------------------------------------------
  const outboundByMessageId = new Map(
    context.outboundMessages.map((message) => [
      normalizeMessageId(message.messageId).toLowerCase(),
      message,
    ]),
  );
  const headerIds: string[] = [];
  const seenHeaderIds = new Set<string>();
  for (const rawHeader of [input.inReplyTo, input.references]) {
    for (const id of extractMessageIds(rawHeader)) {
      const key = id.toLowerCase();
      if (seenHeaderIds.has(key)) continue;
      seenHeaderIds.add(key);
      headerIds.push(id);
    }
  }
  const threadOutbounds = headerIds
    .map((id) => outboundByMessageId.get(id.toLowerCase()))
    .filter((message): message is MatchOutboundMessage => message !== undefined);

  if (threadOutbounds.length > 0) {
    const matches = dedupeByInvoice(
      threadOutbounds
        .map((message) => invoiceById.get(message.invoiceId))
        .filter((invoice): invoice is MatchInvoice => invoice !== undefined)
        .map((invoice) => ({
          invoiceId: invoice.id,
          invoiceNo: invoice.invoiceNo,
          customerName: invoice.customerName,
          basis: "thread" as const,
        })),
    );
    if (matches.length > 0) {
      return {
        ...base,
        mentionedInvoiceNos,
        status: "matched",
        basis: "thread",
        matches,
        candidates: [],
        reason: `Matched via In-Reply-To/References to outbound mail for ${describeInvoices(matches)} (${threadOutbounds.map((m) => m.messageId).join(", ")})`,
        threadMessageIds: threadOutbounds.map((m) => normalizeMessageId(m.messageId)),
      };
    }
  }

  // ---- 2. Invoice numbers in subject or body --------------------------------
  if (mentionedInvoiceNos.length > 0) {
    const knownMentioned = mentionedInvoiceNos
      .map((invoiceNo) => invoiceByNo.get(invoiceNo))
      .filter((invoice): invoice is MatchInvoice => invoice !== undefined);
    const unknownMentioned = mentionedInvoiceNos.filter(
      (invoiceNo) => !invoiceByNo.has(invoiceNo),
    );

    if (senderKnown) {
      const valid = knownMentioned.filter((invoice) =>
        senderCustomerNames.has(invoice.customerName),
      );
      if (valid.length > 0) {
        const matches: MatchedInvoice[] = valid.map((invoice) => ({
          invoiceId: invoice.id,
          invoiceNo: invoice.invoiceNo,
          customerName: invoice.customerName,
          basis: "invoice_number",
        }));
        const ignored: string[] = [];
        if (unknownMentioned.length > 0) ignored.push(`unknown ${unknownMentioned.join(", ")}`);
        const foreign = knownMentioned.filter(
          (invoice) => !senderCustomerNames.has(invoice.customerName),
        );
        if (foreign.length > 0) {
          ignored.push(
            `not owned by sender ${foreign.map((invoice) => invoice.invoiceNo).join(", ")}`,
          );
        }
        return {
          ...base,
          mentionedInvoiceNos,
          status: "matched",
          basis: "invoice_number",
          matches,
          candidates: [],
          reason: `Matched invoice number ${describeInvoices(matches)} mentioned in the message${
            ignored.length > 0 ? ` (ignored: ${ignored.join("; ")})` : ""
          }`,
        };
      }

      const foreign = knownMentioned.filter(
        (invoice) => !senderCustomerNames.has(invoice.customerName),
      );
      const problem =
        foreign.length > 0
          ? `invoice number(s) ${foreign.map((invoice) => invoice.invoiceNo).join(", ")} do not belong to sender ${senderEmail}'s customer`
          : `invoice number(s) ${unknownMentioned.join(", ") || mentionedText} do not exist`;
      return {
        ...base,
        mentionedInvoiceNos,
        status: "unmatched",
        basis: null,
        matches: [],
        candidates: [],
        reason: `Invoice reference rejected: ${problem}; not auto-matching by sender`,
      };
    }

    // Unknown sender: only trust numbers that appear in quoted context or in a
    // Re:/Fwd: subject line (a forwarded/quoted thread). New-text-only numbers
    // from an unknown address are not enough for an automatic match.
    const quotedText = extractQuotedText(input.body);
    const quotedNumbers = new Set(extractInvoiceNumbers(quotedText));
    const subjectLooksLikeThread = /^\s*(re|fwd?|fw|aw|sv)\s*:/i.test(input.subject.trim());
    const quotedSubjectNumbers = new Set(
      subjectLooksLikeThread ? extractInvoiceNumbers(input.subject) : [],
    );
    const trusted = knownMentioned.filter(
      (invoice) =>
        quotedNumbers.has(invoice.invoiceNo) || quotedSubjectNumbers.has(invoice.invoiceNo),
    );
    if (trusted.length > 0) {
      const matches: MatchedInvoice[] = trusted.map((invoice) => ({
        invoiceId: invoice.id,
        invoiceNo: invoice.invoiceNo,
        customerName: invoice.customerName,
        basis: "quoted_thread",
      }));
      return {
        ...base,
        mentionedInvoiceNos,
        status: "matched",
        basis: "quoted_thread",
        matches,
        candidates: [],
        reason: `Matched ${describeInvoices(matches)} from quoted thread text/subject for unknown sender ${senderEmail || "(missing)"}; customer email left unchanged`,
      };
    }

    return {
      ...base,
      mentionedInvoiceNos,
      status: "unmatched",
      basis: null,
      matches: [],
      candidates: [],
      reason: `Sender ${senderEmail || "(missing)"} is not associated with any invoice; invoice reference(s) ${mentionedText} appear only in new text and cannot be verified without thread headers or quoted context`,
    };
  }

  // ---- 3. Sender address -> customer's invoices -----------------------------
  if (!senderKnown) {
    return {
      ...base,
      status: "unmatched",
      basis: null,
      matches: [],
      candidates: [],
      reason: senderEmail
        ? `Sender ${senderEmail} is not associated with any invoice and no thread or invoice number matched`
        : "Inbound message has no usable sender address and no thread or invoice number matched",
    };
  }

  const openInvoices = senderInvoices.filter((invoice) => isOpenInvoiceStatus(invoice.status));
  if (openInvoices.length === 1) {
    const invoice = openInvoices[0];
    const match: MatchedInvoice = {
      invoiceId: invoice.id,
      invoiceNo: invoice.invoiceNo,
      customerName: invoice.customerName,
      basis: "sender_single_open",
    };
    return {
      ...base,
      status: "matched",
      basis: "sender_single_open",
      matches: [match],
      candidates: [],
      reason: `Sender ${senderEmail} is the customer's contact and their only open invoice is ${invoice.invoiceNo}`,
    };
  }

  if (openInvoices.length > 1) {
    const candidates: MatchedInvoice[] = openInvoices.map((invoice) => ({
      invoiceId: invoice.id,
      invoiceNo: invoice.invoiceNo,
      customerName: invoice.customerName,
      basis: "sender_candidates",
    }));
    return {
      ...base,
      status: "needs_classifier",
      basis: "sender_candidates",
      matches: [],
      candidates,
      reason: `Sender ${senderEmail} has ${openInvoices.length} open invoices (${describeInvoices(candidates)}); classifier must pick the invoice(s) referred to`,
    };
  }

  return {
    ...base,
    status: "unmatched",
    basis: null,
    matches: [],
    candidates: [],
    reason: `Sender ${senderEmail} matched customer ${[...senderCustomerNames].join(", ")} but none of their invoices are open`,
  };
}
