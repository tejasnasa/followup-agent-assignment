import { SchedulerError } from "../errors";
import { DEFAULT_MAX_ATTEMPTS, DEFAULT_RETRY_BASE_DELAY_MS } from "./retry";
import { SimulatedMailAdapter } from "./sim";
import { SmtpMailAdapter } from "./smtp";
import type { MailAdapter } from "./types";

export const DEFAULT_MAIL_FROM = "Accounts Receivable <accounts@followup.agent>";

function configError(message: string): SchedulerError {
  return new SchedulerError("MAIL_CONFIG", message, 500);
}

export function getMailFrom(
  env: Record<string, string | undefined> = process.env,
): string {
  return (
    env.EMAIL_FROM?.trim() ||
    env.SMTP_FROM?.trim() ||
    DEFAULT_MAIL_FROM
  );
}

export function parseBooleanEnv(
  raw: string | undefined,
  fallback: boolean,
  name: string,
): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = raw.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(value)) return true;
  if (["false", "0", "no", "off"].includes(value)) return false;
  throw configError(`${name} must be a boolean ("true"/"false")`);
}

export function parseIntegerEnv(
  raw: string | undefined,
  fallback: number,
  name: string,
  options: { min?: number; max?: number } = {},
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw.trim());
  const min = options.min ?? 1;
  const max = options.max ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw configError(
      `${name} must be an integer between ${min} and ${max === Number.MAX_SAFE_INTEGER ? "infinity" : max}`,
    );
  }
  return value;
}

/**
 * Build the transport from env:
 *   MAIL_TRANSPORT=sim  (default) -> simulated outbox only
 *   MAIL_TRANSPORT=smtp          -> Nodemailer SMTP
 */
export function createMailAdapterFromEnv(
  env: Record<string, string | undefined> = process.env,
): MailAdapter {
  const transport = (env.MAIL_TRANSPORT?.trim().toLowerCase() || "sim");
  if (transport === "sim" || transport === "simulated") {
    return new SimulatedMailAdapter();
  }
  if (transport !== "smtp") {
    throw configError(
      `MAIL_TRANSPORT must be "sim" or "smtp" (received "${env.MAIL_TRANSPORT}")`,
    );
  }

  const host = env.SMTP_HOST?.trim();
  if (!host) {
    throw configError("SMTP_HOST is required when MAIL_TRANSPORT=smtp");
  }
  const port = parseIntegerEnv(env.SMTP_PORT, 587, "SMTP_PORT", {
    min: 1,
    max: 65535,
  });
  const secure = parseBooleanEnv(
    env.SMTP_SECURE,
    port === 465,
    "SMTP_SECURE",
  );
  const user = env.SMTP_USER?.trim() || undefined;
  const pass = env.SMTP_PASS ?? undefined;
  const maxConnections = parseIntegerEnv(
    env.SMTP_MAX_CONNECTIONS,
    4,
    "SMTP_MAX_CONNECTIONS",
    { min: 1, max: 20 },
  );

  return new SmtpMailAdapter({
    host,
    port,
    secure,
    user,
    pass,
    pool: true,
    maxConnections,
  });
}

/** Retry policy from env, overridable per tick/unit test. */
export function getMailRetryOptionsFromEnv(
  env: Record<string, string | undefined> = process.env,
): { maxAttempts: number; baseDelayMs: number } {
  return {
    maxAttempts: parseIntegerEnv(
      env.SMTP_MAX_ATTEMPTS,
      DEFAULT_MAX_ATTEMPTS,
      "SMTP_MAX_ATTEMPTS",
      { min: 1, max: 10 },
    ),
    baseDelayMs: parseIntegerEnv(
      env.SMTP_RETRY_BASE_MS,
      DEFAULT_RETRY_BASE_DELAY_MS,
      "SMTP_RETRY_BASE_MS",
      { min: 0, max: 60_000 },
    ),
  };
}
