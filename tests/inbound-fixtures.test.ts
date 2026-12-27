import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { loadSeedPlanFromFixtures } from "../lib/fixtures";
import {
  buildSampleReplyMessage,
  matchInboundEmail,
  parseSampleReplies,
  SAMPLE_NEW_AP_ADDRESS,
  type MatchContext,
  type MatchInvoice,
  type MatchOutboundMessage,
} from "../lib/inbound";
import { buildMessageId } from "../lib/template";

const root = process.cwd();
const plan = loadSeedPlanFromFixtures(root, { testInbox: "agent@verify.test" });
const markdown = readFileSync(path.join(root, "data", "sample_replies.md"), "utf8");
const fixtures = parseSampleReplies(markdown);

function buildContext(overrides?: {
  status?: (invoiceNo: string) => MatchInvoice["status"];
}): { context: MatchContext; invoices: MatchInvoice[] } {
  const invoices: MatchInvoice[] = plan.invoices.map((invoice, index) => ({
    id: index + 1,
    invoiceNo: invoice.invoiceNo,
    customerName: invoice.customerName,
    contactEmail: invoice.contactEmail,
    status: overrides?.status?.(invoice.invoiceNo) ?? "chasing",
  }));
  const outboundMessages: MatchOutboundMessage[] = invoices.flatMap((invoice) =>
    [1, 2, 3].map((stepNo) => ({
      messageId: buildMessageId(invoice.invoiceNo, stepNo),
      invoiceId: invoice.id,
    })),
  );
  return { context: { invoices, outboundMessages }, invoices };
}

const { context } = buildContext();
const invoiceByNo = new Map(plan.invoices.map((invoice) => [invoice.invoiceNo, invoice]));

function inputFor(fixtureNumber: number, includeThread = true) {
  const fixture = fixtures.find((item) => item.number === fixtureNumber)!;
  const built = buildSampleReplyMessage(fixture, {
    invoices: plan.invoices,
    includeThread,
  });
  return {
    fixture,
    built,
    input: {
      from: built.from,
      subject: built.subject ?? "",
      body: built.body,
      inReplyTo: built.inReplyTo,
      references: built.references,
    },
  };
}

describe("sample reply fixtures (data/sample_replies.md)", () => {
  it("parses all 41 sample replies with customer and expected invoice metadata", () => {
    expect(fixtures).toHaveLength(41);
    expect(fixtures.map((fixture) => fixture.number)).toEqual(
      Array.from({ length: 41 }, (_, index) => index + 1),
    );
    expect(fixtures.every((fixture) => fixture.invoiceNos.length > 0)).toBe(true);
    const multi = fixtures.filter((fixture) => fixture.invoiceNos.length > 1);
    expect(multi.map((fixture) => [fixture.number, fixture.invoiceNos])).toEqual([
      [11, ["INV-109", "INV-110", "INV-111"]],
      [32, ["INV-132", "INV-133", "INV-134"]],
    ]);
    for (const fixture of fixtures) {
      expect(fixture.body.length).toBeGreaterThan(0);
      for (const invoiceNo of fixture.invoiceNos) {
        expect(invoiceByNo.get(invoiceNo)?.customerName).toBe(fixture.customerName);
      }
    }
  });

  it("links every one of the 41 sample replies to its expected invoice(s) via thread headers", () => {
    for (const fixture of fixtures) {
      const { input } = inputFor(fixture.number);
      const result = matchInboundEmail(input, context);
      expect(result.status, `sample #${fixture.number}`).toBe("matched");
      expect(result.basis, `sample #${fixture.number}`).toBe("thread");
      expect(
        result.matches.map((match) => match.invoiceNo),
        `sample #${fixture.number}`,
      ).toEqual(fixture.invoiceNos);
      expect(result.matches.every((match) => match.basis === "thread")).toBe(true);
    }
  });

  it("creates all three required links for the multi-invoice replies (#11 and #32)", () => {
    for (const number of [11, 32]) {
      const { fixture, input } = inputFor(number);
      const result = matchInboundEmail(input, context);
      expect(result.status).toBe("matched");
      expect(result.matches).toHaveLength(3);
      expect(result.matches.map((match) => match.invoiceNo)).toEqual(fixture.invoiceNos);
    }
  });

  it("uses the new/unknown sender for sample #15 without changing the customer email on file", () => {
    const { built, input } = inputFor(15);
    expect(built.fromEmail).toBe(SAMPLE_NEW_AP_ADDRESS);
    expect(input.from).toContain(SAMPLE_NEW_AP_ADDRESS);
    const result = matchInboundEmail(input, context);
    expect(result.status).toBe("matched");
    expect(result.basis).toBe("thread");
    expect(result.matches.map((match) => match.invoiceNo)).toEqual(["INV-115"]);
    expect(result.senderKnown).toBe(false);
    // Matching is pure: the planted contact email for INV-115 is untouched.
    expect(invoiceByNo.get("INV-115")?.contactEmail).not.toBe(SAMPLE_NEW_AP_ADDRESS);
  });

  it("matches sample #15 from a quoted/Re: thread even when headers are stripped, but rejects new-text-only references", () => {
    const { built, input } = inputFor(15, false);
    const quoted = matchInboundEmail(input, context);
    expect(quoted.status).toBe("matched");
    expect(quoted.basis).toBe("quoted_thread");
    expect(quoted.matches.map((match) => match.invoiceNo)).toEqual(["INV-115"]);

    const quotedBody = matchInboundEmail(
      {
        ...input,
        subject: "Payment question",
        body: "Please see below.\n\n> Subject: Payment reminder: INV-115\n> Please pay INV-115.",
      },
      context,
    );
    expect(quotedBody.status).toBe("matched");
    expect(quotedBody.basis).toBe("quoted_thread");
    expect(quotedBody.matches.map((match) => match.invoiceNo)).toEqual(["INV-115"]);

    const unverified = matchInboundEmail(
      {
        ...input,
        from: `${SAMPLE_NEW_AP_ADDRESS}`,
        subject: "Payment",
        body: "We paid INV-115 today.",
      },
      context,
    );
    expect(unverified.status).toBe("unmatched");
    expect(unverified.matches).toHaveLength(0);
    expect(unverified.reason).toMatch(/not associated with any invoice/i);
    expect(built.fromEmail).toBe(SAMPLE_NEW_AP_ADDRESS);
  });
});

describe("invoice matching priority order", () => {
  it("priority 1: threading headers win even if the body mentions another invoice", () => {
    const input = {
      from: `${plan.invoices[0].customerName} <${plan.invoices[0].contactEmail}>`,
      subject: "Re: Payment reminder: INV-101",
      body: "Actually this is about INV-101 and INV-102.",
      inReplyTo: buildMessageId("INV-102", 2),
      references: `${buildMessageId("INV-101", 1)} ${buildMessageId("INV-102", 1)}`,
    };
    const result = matchInboundEmail(input, context);
    expect(result.status).toBe("matched");
    expect(result.basis).toBe("thread");
    expect(result.matches.map((match) => match.invoiceNo)).toEqual(["INV-102", "INV-101"]);
  });

  it("priority 2: matches valid INV-numbers in subject/body and ignores unknown or foreign ones", () => {
    const sharma = plan.invoices.find((invoice) => invoice.invoiceNo === "INV-101")!;
    const valid = matchInboundEmail(
      {
        from: `Rakesh Sharma <${sharma.contactEmail}>`,
        subject: "Re: Payment reminder: INV-101",
        body: "We will clear INV-102 too, and INV-999 is a typo; INV-103 is not ours.",
      },
      context,
    );
    expect(valid.status).toBe("matched");
    expect(valid.basis).toBe("invoice_number");
    expect(valid.matches.map((match) => match.invoiceNo)).toEqual(["INV-101", "INV-102"]);
    expect(valid.reason).toContain("INV-999");
    expect(valid.reason).toContain("INV-103");
  });

  it("priority 2: rejects invoice numbers that exist only for a different customer or do not exist", () => {
    const sharma = plan.invoices.find((invoice) => invoice.invoiceNo === "INV-101")!;
    const foreign = matchInboundEmail(
      {
        from: sharma.contactEmail,
        subject: "Re: Payment reminder: INV-103",
        body: "Paying INV-103.",
      },
      context,
    );
    expect(foreign.status).toBe("unmatched");
    expect(foreign.reason).toMatch(/do not belong to sender/i);

    const unknown = matchInboundEmail(
      {
        from: sharma.contactEmail,
        subject: "Re: Payment reminder: INV-999",
        body: "Paying INV-999.",
      },
      context,
    );
    expect(unknown.status).toBe("unmatched");
    expect(unknown.reason).toMatch(/do not exist/i);
  });

  it("priority 3: matches the sender's only open invoice when no thread or invoice number was given", () => {
    const kaveri = plan.invoices.find((invoice) => invoice.invoiceNo === "INV-103")!;
    const result = matchInboundEmail(
      {
        from: `Kaveri Steel Works <${kaveri.contactEmail}>`,
        subject: "Re: your reminder",
        body: "Already paid, please check your account.",
      },
      context,
    );
    expect(result.status).toBe("matched");
    expect(result.basis).toBe("sender_single_open");
    expect(result.matches.map((match) => match.invoiceNo)).toEqual(["INV-103"]);
  });

  it("priority 3: asks the classifier (candidate links) when the sender has several open invoices", () => {
    const sharma = plan.invoices.find((invoice) => invoice.invoiceNo === "INV-101")!;
    const result = matchInboundEmail(
      {
        from: sharma.contactEmail,
        subject: "Re: your reminder",
        body: "Will clear this along with the other one.",
      },
      context,
    );
    expect(result.status).toBe("needs_classifier");
    expect(result.basis).toBe("sender_candidates");
    expect(result.matches).toHaveLength(0);
    expect(result.candidates.map((match) => match.invoiceNo)).toEqual(["INV-101", "INV-102"]);
    expect(result.reason).toMatch(/classifier/i);
  });

  it("priority 3: only counts open invoices as candidates", () => {
    const partial = buildContext({
      status: (invoiceNo) => (invoiceNo === "INV-101" ? "paid" : "chasing"),
    });
    const sharma = plan.invoices.find((invoice) => invoice.invoiceNo === "INV-101")!;
    const result = matchInboundEmail(
      {
        from: sharma.contactEmail,
        subject: "Re: your reminder",
        body: "Which one do you mean?",
      },
      partial.context,
    );
    expect(result.status).toBe("matched");
    expect(result.basis).toBe("sender_single_open");
    expect(result.matches.map((match) => match.invoiceNo)).toEqual(["INV-102"]);
  });

  it("priority 4: returns unmatched for unknown senders, closed customers and empty clues", () => {
    const unknown = matchInboundEmail(
      { from: "stranger@unknown.test", subject: "Hello", body: "Who are you?" },
      context,
    );
    expect(unknown.status).toBe("unmatched");
    expect(unknown.matches).toHaveLength(0);
    expect(unknown.reason).toMatch(/not associated with any invoice/i);

    const closed = buildContext({ status: () => "paid" });
    const sharma = plan.invoices.find((invoice) => invoice.invoiceNo === "INV-101")!;
    const noOpen = matchInboundEmail(
      { from: sharma.contactEmail, subject: "Re: reminder", body: "Thanks." },
      closed.context,
    );
    expect(noOpen.status).toBe("unmatched");
    expect(noOpen.reason).toMatch(/none of their invoices are open/i);
  });

  it("handles multiple distinct outbound references and unknown header ids", () => {
    const shree = plan.invoices.find((invoice) => invoice.invoiceNo === "INV-109")!;
    const result = matchInboundEmail(
      {
        from: shree.contactEmail,
        subject: "Re: all three invoices",
        body: "All three are approved.",
        references: [
          "<not-ours@other.test>",
          buildMessageId("INV-109", 1),
          buildMessageId("INV-110", 2),
          buildMessageId("INV-111", 1),
        ],
      },
      context,
    );
    expect(result.status).toBe("matched");
    expect(result.basis).toBe("thread");
    expect(result.matches.map((match) => match.invoiceNo)).toEqual([
      "INV-109",
      "INV-110",
      "INV-111",
    ]);
  });

  it("ignores an unrecognised thread header and falls through to invoice-number matching", () => {
    const patel = plan.invoices.find((invoice) => invoice.invoiceNo === "INV-104")!;
    const result = matchInboundEmail(
      {
        from: patel.contactEmail,
        subject: "Re: Payment reminder: INV-104",
        body: "Payment done yesterday.",
        inReplyTo: "<unrelated@elsewhere.test>",
        references: "<unrelated@elsewhere.test>",
      },
      context,
    );
    expect(result.status).toBe("matched");
    expect(result.basis).toBe("invoice_number");
    expect(result.matches.map((match) => match.invoiceNo)).toEqual(["INV-104"]);
  });
});
