import { SchedulerError } from "../errors";

export type InboundTransport = "sim" | "imap";

export interface ImapConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  mailbox: string;
}

function configError(message: string): SchedulerError {
  return new SchedulerError("INBOUND_CONFIG", message, 500);
}

/** `INBOUND_TRANSPORT=sim` (default) or `imap`. */
export function getInboundTransport(
  env: Record<string, string | undefined> = process.env,
): InboundTransport {
  const raw = env.INBOUND_TRANSPORT?.trim().toLowerCase() || "sim";
  if (raw === "sim" || raw === "simulated") return "sim";
  if (raw === "imap") return "imap";
  throw configError(
    `INBOUND_TRANSPORT must be "sim" or "imap" (received "${env.INBOUND_TRANSPORT}")`,
  );
}

function parsePort(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") return 993;
  const value = Number(raw.trim());
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw configError("IMAP_PORT must be an integer between 1 and 65535");
  }
  return value;
}

function parseSecure(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = raw.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(value)) return true;
  if (["false", "0", "no", "off"].includes(value)) return false;
  throw configError('IMAP_SECURE must be a boolean ("true"/"false")');
}

/** Returns null when inbound transport is `sim` (no IMAP polling). */
export function getImapConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): ImapConfig | null {
  if (getInboundTransport(env) !== "imap") return null;

  const host = env.IMAP_HOST?.trim();
  if (!host) throw configError("IMAP_HOST is required when INBOUND_TRANSPORT=imap");
  const user = env.IMAP_USER?.trim();
  if (!user) throw configError("IMAP_USER is required when INBOUND_TRANSPORT=imap");
  const port = parsePort(env.IMAP_PORT);
  const pass = env.IMAP_PASS ?? "";
  const mailbox = env.IMAP_MAILBOX?.trim() || "INBOX";

  return {
    host,
    port,
    secure: parseSecure(env.IMAP_SECURE, port === 993),
    user,
    pass,
    mailbox,
  };
}
