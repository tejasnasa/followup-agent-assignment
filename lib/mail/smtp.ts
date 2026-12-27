import { createTransport, getTestMessageUrl, type Transporter } from "nodemailer";

import type { MailAdapter, MailSendResult, OutboundEmail } from "./types";

export interface SmtpAdapterConfig {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  /** Pool connections within one adapter lifetime (default true). */
  pool?: boolean;
  maxConnections?: number;
  /** Connection/greeting timeout per socket in ms (default 15s). */
  timeoutMs?: number;
}

export function normalizeMessageId(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return trimmed;
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) return trimmed;
  return `<${trimmed.replace(/^<+/, "").replace(/>+$/, "")}>`;
}

/**
 * Real SMTP outbound transport using Nodemailer. The scheduler reserves a
 * deterministic Message-ID per invoice/step attempt and passes it explicitly;
 * the Message-ID and threading headers actually used are sent verbatim, and
 * the returned Message-ID is what gets stored in `email_messages`.
 */
export class SmtpMailAdapter implements MailAdapter {
  readonly name = "smtp";
  readonly sendConcurrency: number;
  private readonly transporter: Transporter;

  constructor(config: SmtpAdapterConfig) {
    const timeoutMs = config.timeoutMs ?? 15_000;
    const maxConnections = Math.max(1, Math.trunc(config.maxConnections ?? 4));
    this.sendConcurrency = maxConnections;

    this.transporter = createTransport({
      host: config.host,
      port: config.port,
      secure: config.secure,
      auth: config.user ? { user: config.user, pass: config.pass ?? "" } : undefined,
      pool: config.pool ?? true,
      maxConnections,
      maxMessages: 1000,
      connectionTimeout: timeoutMs,
      greetingTimeout: timeoutMs,
      socketTimeout: timeoutMs * 2,
    });
  }

  async sendOutbound(email: OutboundEmail): Promise<MailSendResult> {
    const rawInfo = await this.transporter.sendMail({
      from: email.from,
      to: email.to,
      subject: email.subject,
      text: email.body,
      messageId: email.messageId,
      inReplyTo: email.inReplyTo ?? undefined,
      references: email.references ?? undefined,
      date: email.sentAt,
    });
    const info = rawInfo as {
      messageId?: unknown;
      response?: unknown;
      accepted?: unknown;
      rejected?: unknown;
    };

    const returnedMessageId =
      typeof info.messageId === "string" && info.messageId.trim() !== ""
        ? normalizeMessageId(info.messageId)
        : email.messageId;

    const previewUrlRaw = getTestMessageUrl(rawInfo);

    const toAddressList = (value: unknown): string[] | undefined =>
      Array.isArray(value) ? value.map((entry) => String(entry)) : undefined;

    return {
      messageId: returnedMessageId,
      response: typeof info.response === "string" ? info.response : undefined,
      accepted: toAddressList(info.accepted),
      rejected: toAddressList(info.rejected),
      previewUrl:
        typeof previewUrlRaw === "string" && previewUrlRaw ? previewUrlRaw : undefined,
    };
  }

  async close(): Promise<void> {
    this.transporter.close();
  }
}
