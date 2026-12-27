import net from "node:net";

import { describe, expect, it } from "vitest";

import {
  DEFAULT_MAIL_FROM,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_RETRY_BASE_DELAY_MS,
  MailDeliveryError,
  SimulatedMailAdapter,
  SmtpMailAdapter,
  createMailAdapterFromEnv,
  getMailFrom,
  getMailRetryOptionsFromEnv,
  isTransientMailError,
  normalizeMessageId,
  sendWithRetry,
  type MailAdapter,
  type OutboundEmail,
} from "../lib/mail";

const baseEmail: OutboundEmail = {
  invoiceId: 1,
  invoiceNo: "INV-101",
  customerName: "Sharma Traders",
  stepNo: 1,
  stepName: "Reminder",
  attempt: 1,
  messageId: "<inv-101.step-1@followup.agent>",
  inReplyTo: null,
  references: null,
  from: "Accounts Receivable <accounts@followup.agent>",
  to: "agent+sharma-traders@verify.test",
  subject: "Payment reminder: INV-101",
  body: "Dear Rakesh Sharma,\n\nInvoice INV-101 for Rs 75,090 is outstanding.",
  sentAt: new Date("2026-12-26T00:00:00.000Z"),
};

function smtpError(message: string, fields: Record<string, unknown>) {
  return Object.assign(new Error(message), fields);
}

describe("mail retry policy", () => {
  it("retries transient SMTP responses with exponential backoff and returns the successful result", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const adapter: MailAdapter = {
      name: "test-transient",
      async sendOutbound(email) {
        calls += 1;
        if (calls < 3) {
          throw smtpError("451 temporary failure", {
            code: "EENVELOPE",
            responseCode: 451,
          });
        }
        return { messageId: email.messageId, response: "250 OK" };
      },
    };

    const result = await sendWithRetry(adapter, baseEmail, {
      maxAttempts: 4,
      baseDelayMs: 500,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(calls).toBe(3);
    expect(sleeps).toEqual([500, 1000]);
    expect(result.messageId).toBe("<inv-101.step-1@followup.agent>");
  });

  it("gives up after maxAttempts on persistent transient failures", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const adapter: MailAdapter = {
      name: "test-down",
      async sendOutbound() {
        calls += 1;
        throw smtpError("connection reset", { code: "ECONNRESET" });
      },
    };

    await expect(
      sendWithRetry(adapter, baseEmail, {
        maxAttempts: 3,
        baseDelayMs: 250,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }),
    ).rejects.toMatchObject({
      name: "MailDeliveryError",
      attempts: 3,
      transient: true,
      code: "ECONNRESET",
    });

    expect(calls).toBe(3);
    expect(sleeps).toEqual([250, 500]);
  });

  it("does not retry permanent 5xx or auth failures", async () => {
    for (const fields of [
      { responseCode: 550 },
      { code: "EAUTH" },
      { code: "EENVELOPE", responseCode: 553 },
      { message: "unknown local bug" },
    ]) {
      let calls = 0;
      const sleeps: number[] = [];
      const adapter: MailAdapter = {
        name: "test-permanent",
        async sendOutbound() {
          calls += 1;
          throw smtpError("rejected", fields);
        },
      };

      const error = await sendWithRetry(adapter, baseEmail, {
        maxAttempts: 3,
        baseDelayMs: 500,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(MailDeliveryError);
      expect(error).toMatchObject({ attempts: 1, transient: false });
      expect(calls).toBe(1);
      expect(sleeps).toEqual([]);
    }
  });

  it("classifies transient and permanent error shapes", () => {
    expect(isTransientMailError({ responseCode: 421 })).toBe(true);
    expect(isTransientMailError({ responseCode: "452" })).toBe(true);
    expect(isTransientMailError({ response: "450 4.7.1 try later" })).toBe(true);
    expect(isTransientMailError({ code: "ETIMEDOUT" })).toBe(true);
    expect(isTransientMailError({ code: "ECONNECTION" })).toBe(true);
    expect(isTransientMailError({ transient: true })).toBe(true);
    expect(isTransientMailError({ responseCode: 550 })).toBe(false);
    expect(isTransientMailError({ code: "EAUTH" })).toBe(false);
    expect(isTransientMailError({ code: "EENVELOPE" })).toBe(false);
    expect(isTransientMailError(new Error("random bug"))).toBe(false);
  });

  it("simulated adapter is a no-op that returns the reserved Message-ID", async () => {
    const adapter = createMailAdapterFromEnv({ MAIL_TRANSPORT: "sim" });
    expect(adapter).toBeInstanceOf(SimulatedMailAdapter);
    const result = await adapter.sendOutbound(baseEmail);
    expect(result.messageId).toBe("<inv-101.step-1@followup.agent>");
    expect(result.response).toContain("simulated outbox");
  });
});

describe("mail config", () => {
  it("defaults to the simulated transport and reads SMTP config", async () => {
    expect(createMailAdapterFromEnv({})).toBeInstanceOf(SimulatedMailAdapter);
    expect(createMailAdapterFromEnv({ MAIL_TRANSPORT: "sim" })).toBeInstanceOf(
      SimulatedMailAdapter,
    );

    const smtp = createMailAdapterFromEnv({
      MAIL_TRANSPORT: "smtp",
      SMTP_HOST: "smtp.verify.test",
      SMTP_PORT: "2525",
      SMTP_SECURE: "false",
      SMTP_USER: "agent",
      SMTP_PASS: "secret",
      SMTP_MAX_CONNECTIONS: "2",
    });
    expect(smtp).toBeInstanceOf(SmtpMailAdapter);
    await smtp.close?.();
  });

  it("rejects incomplete or invalid SMTP config with clear errors", () => {
    expect(() =>
      createMailAdapterFromEnv({ MAIL_TRANSPORT: "smtp" }),
    ).toThrowError(/SMTP_HOST is required/);
    expect(() =>
      createMailAdapterFromEnv({ MAIL_TRANSPORT: "pigeon" }),
    ).toThrowError(/MAIL_TRANSPORT must be "sim" or "smtp"/);
    expect(() =>
      createMailAdapterFromEnv({
        MAIL_TRANSPORT: "smtp",
        SMTP_HOST: "smtp.verify.test",
        SMTP_PORT: "70000",
      }),
    ).toThrowError(/SMTP_PORT/);
    expect(() =>
      createMailAdapterFromEnv({
        MAIL_TRANSPORT: "smtp",
        SMTP_HOST: "smtp.verify.test",
        SMTP_SECURE: "sometimes",
      }),
    ).toThrowError(/SMTP_SECURE/);
    expect(() =>
      createMailAdapterFromEnv({
        MAIL_TRANSPORT: "smtp",
        SMTP_HOST: "smtp.verify.test",
        SMTP_MAX_CONNECTIONS: "0",
      }),
    ).toThrowError(/SMTP_MAX_CONNECTIONS/);
  });

  it("resolves sender and retry env with defaults and overrides", () => {
    expect(getMailFrom({})).toBe(DEFAULT_MAIL_FROM);
    expect(getMailFrom({ SMTP_FROM: "smtp@verify.test" })).toBe("smtp@verify.test");
    expect(
      getMailFrom({ SMTP_FROM: "smtp@verify.test", EMAIL_FROM: "email@verify.test" }),
    ).toBe("email@verify.test");

    expect(getMailRetryOptionsFromEnv({})).toEqual({
      maxAttempts: DEFAULT_MAX_ATTEMPTS,
      baseDelayMs: DEFAULT_RETRY_BASE_DELAY_MS,
    });
    expect(
      getMailRetryOptionsFromEnv({
        SMTP_MAX_ATTEMPTS: "5",
        SMTP_RETRY_BASE_MS: "0",
      }),
    ).toEqual({ maxAttempts: 5, baseDelayMs: 0 });
    expect(() =>
      getMailRetryOptionsFromEnv({ SMTP_MAX_ATTEMPTS: "0" }),
    ).toThrowError(/SMTP_MAX_ATTEMPTS/);
  });

  it("normalizes Message-IDs", () => {
    expect(normalizeMessageId("<a@b>")).toBe("<a@b>");
    expect(normalizeMessageId(" a@b ")).toBe("<a@b>");
  });
});

interface FakeSmtpServer {
  port: number;
  messages: string[];
  close: () => Promise<void>;
}

/** Minimal plaintext SMTP sink for testing the real Nodemailer adapter offline. */
async function startFakeSmtp(): Promise<FakeSmtpServer> {
  const messages: string[] = [];
  const sockets = new Set<net.Socket>();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    let dataMode = false;
    socket.write("220 localhost ESMTP followup-test\r\n");

    socket.on("data", (chunk: string) => {
      buffer += chunk;
      while (true) {
        if (!dataMode) {
          const lineEnd = buffer.indexOf("\r\n");
          if (lineEnd === -1) break;
          const line = buffer.slice(0, lineEnd);
          buffer = buffer.slice(lineEnd + 2);
          const command = line.toUpperCase();
          if (command.startsWith("EHLO") || command.startsWith("HELO")) {
            socket.write("250-localhost\r\n250 8BITMIME\r\n");
          } else if (command.startsWith("MAIL FROM")) {
            socket.write("250 2.1.0 Sender OK\r\n");
          } else if (command.startsWith("RCPT TO")) {
            socket.write("250 2.1.5 Recipient OK\r\n");
          } else if (command === "DATA") {
            dataMode = true;
            socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
            break;
          } else if (command === "QUIT") {
            socket.write("221 2.0.0 Bye\r\n");
            socket.end();
            return;
          } else {
            socket.write("250 2.0.0 OK\r\n");
          }
        } else {
          const terminator = buffer.indexOf("\r\n.\r\n");
          if (terminator === -1) break;
          messages.push(buffer.slice(0, terminator));
          buffer = buffer.slice(terminator + 5);
          dataMode = false;
          socket.write(
            `250 2.0.0 Ok: queued [STATUS=250 MSGID=fake-${messages.length}]\r\n`,
          );
        }
      }
    });
    socket.on("error", () => {
      sockets.delete(socket);
    });
    socket.on("close", () => {
      sockets.delete(socket);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Fake SMTP server did not bind a TCP port");
  }

  return {
    port: address.port,
    messages,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

function rawHeader(raw: string, name: string): string | null {
  const head = raw.split("\r\n\r\n")[0] ?? "";
  const unfolded = head.replace(/\r\n[ \t]+/g, " ");
  const prefix = `${name.toLowerCase()}:`;
  for (const line of unfolded.split("\r\n")) {
    if (line.toLowerCase().startsWith(prefix)) {
      return line.slice(prefix.length).trim();
    }
  }
  return null;
}

function decodedBody(raw: string): string {
  const splitAt = raw.indexOf("\r\n\r\n");
  if (splitAt === -1) return "";
  const body = raw.slice(splitAt + 4);
  const encoding = (rawHeader(raw, "content-transfer-encoding") ?? "").toLowerCase();
  if (encoding === "base64") {
    return Buffer.from(body.replace(/\r\n/g, ""), "base64").toString("utf8");
  }
  if (encoding === "quoted-printable") {
    return body
      .replace(/=\r\n/g, "")
      .replace(/=([0-9A-F]{2})/gi, (_match, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      );
  }
  return body;
}

describe("SMTP adapter (real Nodemailer SMTP against a local sink)", () => {
  it(
    "sends templated mail with Message-ID/In-Reply-To/References and reports the returned Message-ID",
    async () => {
      const fake = await startFakeSmtp();
      const adapter = new SmtpMailAdapter({
        host: "127.0.0.1",
        port: fake.port,
        secure: false,
        pool: true,
        maxConnections: 2,
        timeoutMs: 5_000,
      });

      try {
        const first = await adapter.sendOutbound(baseEmail);
        expect(first.messageId).toBe("<inv-101.step-1@followup.agent>");
        expect(first.previewUrl).toBe(
          "https://ethereal.email/message/fake-1",
        );

        const second = await adapter.sendOutbound({
          ...baseEmail,
          stepNo: 2,
          stepName: "Follow-up",
          messageId: "<inv-101.step-2@followup.agent>",
          inReplyTo: "<inv-101.step-1@followup.agent>",
          references: "<inv-101.step-1@followup.agent>",
          subject: "Following up: INV-101",
          body: "Following up on invoice INV-101 for Rs 75,090.",
        });
        expect(second.messageId).toBe("<inv-101.step-2@followup.agent>");
        expect(second.previewUrl).toBe(
          "https://ethereal.email/message/fake-2",
        );

        // Give the sink a moment to finish reading DATA even if Nodemailer
        // resolved just ahead of our socket handler.
        for (let i = 0; i < 50 && fake.messages.length < 2; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(fake.messages).toHaveLength(2);

        const [m1, m2] = fake.messages;
        expect(rawHeader(m1, "message-id")).toBe(
          "<inv-101.step-1@followup.agent>",
        );
        expect(rawHeader(m1, "subject")).toBe("Payment reminder: INV-101");
        expect(rawHeader(m1, "from")).toContain("Accounts Receivable");
        expect(rawHeader(m1, "to")).toBe("agent+sharma-traders@verify.test");
        expect(rawHeader(m1, "in-reply-to")).toBeNull();
        expect(rawHeader(m1, "references")).toBeNull();
        expect(rawHeader(m1, "date")).toBeTruthy();
        expect(decodedBody(m1)).toContain("Dear Rakesh Sharma,");
        expect(decodedBody(m1)).toContain("Rs 75,090");

        expect(rawHeader(m2, "message-id")).toBe(
          "<inv-101.step-2@followup.agent>",
        );
        expect(rawHeader(m2, "in-reply-to")).toBe(
          "<inv-101.step-1@followup.agent>",
        );
        expect(rawHeader(m2, "references")).toBe(
          "<inv-101.step-1@followup.agent>",
        );
        expect(rawHeader(m2, "subject")).toBe("Following up: INV-101");
      } finally {
        await adapter.close();
        await fake.close();
      }
    },
    15_000,
  );
});
