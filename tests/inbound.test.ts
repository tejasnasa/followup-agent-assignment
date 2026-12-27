import { describe, expect, it } from "vitest";

import { SchedulerError } from "../lib/errors";
import {
  getImapConfigFromEnv,
  getInboundTransport,
  parseRawInboundEmail,
  parseSimReplyInput,
} from "../lib/inbound";
import {
  extractInvoiceNumbers,
  extractMessageIds,
  extractQuotedText,
  normalizeEmailAddress,
  normalizeMessageId,
} from "../lib/message-id";

const rawReply = [
  'From: "Rakesh Sharma" <rakesh@sharma.test>',
  "To: Accounts Receivable <accounts@followup.agent>",
  "Subject: Re: Payment reminder: INV-101",
  "Date: Sat, 26 Dec 2026 10:00:00 +0530",
  "Message-ID: <reply-101@sharma.test>",
  "In-Reply-To: <inv-101.step-2@followup.agent>",
  "References: <inv-101.step-1@followup.agent>",
  " <inv-101.step-2@followup.agent>",
  'Content-Type: multipart/alternative; boundary="reply-boundary"',
  "",
  "--reply-boundary",
  "Content-Type: text/plain; charset=utf-8",
  "",
  "Hi, we will release the payment for INV-101 by 30th December.",
  "",
  "> On 26 Dec 2026, Accounts Receivable wrote:",
  "> Payment reminder: INV-101",
  "",
  "--reply-boundary",
  "Content-Type: text/html; charset=utf-8",
  "",
  "<p>Hi, we will release the payment for <b>INV-101</b> by 30th December.</p>",
  "",
  "--reply-boundary--",
  "",
].join("\r\n");

describe("message-id / address / invoice helpers", () => {
  it("normalises Message-IDs without double-wrapping", () => {
    expect(normalizeMessageId("abc@test")).toBe("<abc@test>");
    expect(normalizeMessageId(" <abc@test> ")).toBe("<abc@test>");
    expect(normalizeMessageId("")).toBe("");
  });

  it("extracts folded, array and bare Message-IDs in order without duplicates", () => {
    expect(extractMessageIds("<a@x> <b@x> <A@X>")).toEqual(["<a@x>", "<b@x>"]);
    expect(extractMessageIds(["<a@x>", "b@x"])).toEqual(["<a@x>", "<b@x>"]);
    expect(extractMessageIds(null)).toEqual([]);
    expect(extractMessageIds("")).toEqual([]);
  });

  it("extracts lower-case addresses from display names and bare addresses", () => {
    expect(normalizeEmailAddress('"Rakesh" <Rakesh@Sharma.TEST>')).toBe("rakesh@sharma.test");
    expect(normalizeEmailAddress("ap@sharma.test")).toBe("ap@sharma.test");
    expect(normalizeEmailAddress("not an address")).toBe("");
    expect(normalizeEmailAddress(null)).toBe("");
  });

  it("extracts INV-n numbers case-insensitively, deduped, without matching longer ids", () => {
    expect(extractInvoiceNumbers("Re: INV-101, inv-102 and INV-101; not INVX-1 or INV-")).toEqual([
      "INV-101",
      "INV-102",
    ]);
    expect(extractInvoiceNumbers(null)).toEqual([]);
  });

  it("extracts quoted text from > blocks and Original Message sections", () => {
    expect(
      extractQuotedText(
        "Fresh reply\n\n> Subject: Payment reminder: INV-101\n>> We will pay INV-101.",
      ),
    ).toContain("INV-101");
    expect(
      extractQuotedText("Fresh reply\n-----Original Message-----\nSubject: INV-102\nBody"),
    ).toContain("INV-102");
    expect(extractQuotedText("No quoted text at all INV-103")).toBe("");
  });
});

describe("raw RFC822 inbound parser", () => {
  it("parses headers, multipart text body, addresses, threading ids and raw source", async () => {
    const parsed = await parseRawInboundEmail(rawReply, { uid: 42, source: "imap" });

    expect(parsed.messageId).toBe("<reply-101@sharma.test>");
    expect(parsed.inReplyTo).toBe("<inv-101.step-2@followup.agent>");
    expect(parsed.references).toBe(
      "<inv-101.step-1@followup.agent> <inv-101.step-2@followup.agent>",
    );
    expect(parsed.fromEmail).toBe("rakesh@sharma.test");
    expect(parsed.from).toContain("rakesh@sharma.test");
    expect(parsed.to).toContain("accounts@followup.agent");
    expect(parsed.subject).toBe("Re: Payment reminder: INV-101");
    expect(parsed.body).toContain("we will release the payment for INV-101");
    expect(parsed.body).not.toContain("<b>INV-101</b>");
    expect(parsed.rawMessage).toBe(rawReply);
    expect(parsed.uid).toBe(42);
    expect(parsed.source).toBe("imap");
    expect(parsed.date?.toISOString()).toBe("2026-12-26T04:30:00.000Z");
  });

  it("falls back to stripped HTML when no text/plain part exists", async () => {
    const htmlRaw = [
      "From: Accounts <accounts@kaveri.test>",
      "To: accounts@followup.agent",
      "Subject: Re: Payment reminder: INV-103",
      "Message-ID: <html-only@kaveri.test>",
      "Content-Type: text/html; charset=utf-8",
      "",
      "<p>We have not processed INV-103.</p><p>Please raise a credit note.</p>",
    ].join("\r\n");
    const parsed = await parseRawInboundEmail(htmlRaw);
    expect(parsed.fromEmail).toBe("accounts@kaveri.test");
    expect(parsed.body).toContain("We have not processed INV-103");
    expect(parsed.body).toContain("Please raise a credit note");
    expect(parsed.source).toBe("imap");
  });
});

describe("inbound configuration", () => {
  it("defaults to simulator mode and returns no IMAP config", () => {
    expect(getInboundTransport({})).toBe("sim");
    expect(getInboundTransport({ INBOUND_TRANSPORT: "SIMULATED" })).toBe("sim");
    expect(getImapConfigFromEnv({ INBOUND_TRANSPORT: "sim" })).toBeNull();
  });

  it("builds a complete IMAP config from env with sensible defaults", () => {
    expect(
      getImapConfigFromEnv({
        INBOUND_TRANSPORT: "imap",
        IMAP_HOST: "imap.test.local",
        IMAP_USER: "inbox@test.local",
        IMAP_PASS: "secret",
      }),
    ).toEqual({
      host: "imap.test.local",
      port: 993,
      secure: true,
      user: "inbox@test.local",
      pass: "secret",
      mailbox: "INBOX",
    });

    expect(
      getImapConfigFromEnv({
        INBOUND_TRANSPORT: "imap",
        IMAP_HOST: "imap.test.local",
        IMAP_PORT: "1143",
        IMAP_SECURE: "false",
        IMAP_USER: "inbox@test.local",
        IMAP_PASS: "secret",
        IMAP_MAILBOX: "Replies",
      }),
    ).toMatchObject({ port: 1143, secure: false, mailbox: "Replies" });
  });

  it("rejects invalid transport and missing IMAP settings with INBOUND_CONFIG", () => {
    expect(() => getInboundTransport({ INBOUND_TRANSPORT: "pop3" })).toThrow(SchedulerError);
    expect(() =>
      getImapConfigFromEnv({ INBOUND_TRANSPORT: "imap", IMAP_USER: "u" }),
    ).toThrow(/IMAP_HOST is required/);
    expect(() =>
      getImapConfigFromEnv({ INBOUND_TRANSPORT: "imap", IMAP_HOST: "h", IMAP_USER: "u", IMAP_PORT: "0" }),
    ).toThrow(/IMAP_PORT/);
    expect(() =>
      getImapConfigFromEnv({
        INBOUND_TRANSPORT: "imap",
        IMAP_HOST: "h",
        IMAP_USER: "u",
        IMAP_SECURE: "maybe",
      }),
    ).toThrow(/IMAP_SECURE/);
  });
});

describe("simulator reply payload parsing", () => {
  it("normalises structured JSON fields for the shared ingest pipeline", async () => {
    const input = await parseSimReplyInput({
      from: "Rakesh <rakesh@sharma.test>",
      subject: "Re: Payment reminder: INV-101",
      body: "Paying by 30th December",
      inReplyTo: "<inv-101.step-1@followup.agent>",
      references: ["<inv-101.step-1@followup.agent>"],
      uid: 7,
      receivedAt: "2026-12-26T05:00:00.000Z",
    });
    expect(input).toMatchObject({
      from: "Rakesh <rakesh@sharma.test>",
      subject: "Re: Payment reminder: INV-101",
      body: "Paying by 30th December",
      inReplyTo: "<inv-101.step-1@followup.agent>",
      references: ["<inv-101.step-1@followup.agent>"],
      uid: 7,
      source: "sim",
      receivedAt: "2026-12-26T05:00:00.000Z",
    });
  });

  it("accepts `text` as an alias for body", async () => {
    const input = await parseSimReplyInput({
      from: "a@b.test",
      subject: "Re: INV-101",
      text: "hello",
    });
    expect(input.body).toBe("hello");
  });

  it("parses raw RFC822 and allows structured overrides", async () => {
    const fromRaw = await parseSimReplyInput({ raw: rawReply, uid: 99 });
    expect(fromRaw.from).toContain("rakesh@sharma.test");
    expect(fromRaw.messageId).toBe("<reply-101@sharma.test>");
    expect(fromRaw.source).toBe("sim");
    expect(fromRaw.uid).toBe(99);

    const overridden = await parseSimReplyInput({
      raw: rawReply,
      uid: 100,
      from: "someone@new.test",
      body: "override body",
    });
    expect(overridden.from).toBe("someone@new.test");
    expect(overridden.body).toBe("override body");
    expect(overridden.inReplyTo).toBe("<inv-101.step-2@followup.agent>");
  });

  it("rejects payloads with no from and no raw source or with invalid uid", async () => {
    await expect(parseSimReplyInput({ body: "hi" })).rejects.toMatchObject({
      name: "SchedulerError",
      code: "INVALID_REPLY",
    });
    await expect(
      parseSimReplyInput({ from: "a@b.test", body: "hi", uid: 0 }),
    ).rejects.toMatchObject({ code: "INVALID_REPLY" });
  });
});
