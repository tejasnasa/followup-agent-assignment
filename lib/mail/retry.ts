import type { MailAdapter, MailSendResult, OutboundEmail } from "./types";

export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_RETRY_BASE_DELAY_MS = 500;

export interface RetryOptions {
  /** Total tries per outbound email, including the first one. */
  maxAttempts?: number;
  /** First backoff delay; doubles each retry (500 -> 1000 -> ...). */
  baseDelayMs?: number;
  /** Injectable sleep for deterministic tests. */
  sleep?: (ms: number) => Promise<void>;
}

/** Final delivery error carrying retry metadata for the failed-step activity log. */
export class MailDeliveryError extends Error {
  readonly attempts: number;
  readonly transient: boolean;
  readonly code: string | null;
  readonly responseCode: number | null;
  readonly cause?: unknown;

  constructor(
    message: string,
    options: {
      attempts: number;
      transient: boolean;
      code?: string | null;
      responseCode?: number | null;
      cause?: unknown;
    },
  ) {
    super(message);
    this.name = "MailDeliveryError";
    this.attempts = options.attempts;
    this.transient = options.transient;
    this.code = options.code ?? null;
    this.responseCode = options.responseCode ?? null;
    this.cause = options.cause;
  }
}

const TRANSIENT_CODES = new Set([
  "ECONNECTION",
  "ETIMEDOUT",
  "ESOCKET",
  "EDNS",
  "ECONNRESET",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "EAI_AGAIN",
]);

const PERMANENT_CODES = new Set([
  "EAUTH",
  "EMESSAGE",
  "ESTREAM",
  "EENVELOPE",
  "EADDRESS",
  "ESENDER",
]);

function asRecord(error: unknown): Record<string, unknown> {
  return typeof error === "object" && error !== null
    ? (error as Record<string, unknown>)
    : {};
}

export function getErrorCode(error: unknown): string | null {
  const record = asRecord(error);
  if (typeof record.code === "string" && record.code.trim() !== "") {
    return record.code.trim().toUpperCase();
  }
  if (typeof record.errno === "string" && record.errno.trim() !== "") {
    return record.errno.trim().toUpperCase();
  }
  return null;
}

export function getResponseCode(error: unknown): number | null {
  const record = asRecord(error);
  const direct = record.responseCode ?? record.statusCode;
  if (typeof direct === "number" && Number.isFinite(direct)) return direct;
  if (typeof direct === "string" && /^\d{3}$/.test(direct.trim())) {
    return Number(direct.trim());
  }
  const response = record.response;
  if (typeof response === "string") {
    const match = /^([45]\d\d)\b/.exec(response.trim());
    if (match) return Number(match[1]);
  }
  return null;
}

/**
 * Only retry transient SMTP failures: 4xx responses, connection/timeout/DNS
 * errors, or errors explicitly marked `transient: true`. 5xx, auth and
 * malformed-message errors fail fast. Unknown errors are treated as permanent
 * unless they carry a transient marker/code so we do not spin on bugs.
 */
export function isTransientMailError(error: unknown): boolean {
  const record = asRecord(error);
  if (typeof record.transient === "boolean") return record.transient;

  const responseCode = getResponseCode(error);
  if (responseCode !== null) {
    return responseCode >= 400 && responseCode < 500;
  }

  const code = getErrorCode(error);
  if (code) {
    if (TRANSIENT_CODES.has(code)) return true;
    if (PERMANENT_CODES.has(code)) return false;
  }
  return false;
}

export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === "string") return error;
  try {
    const json = JSON.stringify(error);
    if (json && json !== "{}") return json;
  } catch {
    // fall through
  }
  return String(error);
}

function normalizeMaxAttempts(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_MAX_ATTEMPTS;
  }
  return Math.max(1, Math.floor(value));
}

function normalizeBaseDelayMs(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_RETRY_BASE_DELAY_MS;
  }
  return Math.max(0, Math.round(value));
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Send one email with exponential backoff on transient failures. A successful
 * retry returns the transport's result; exhausted/permanent failures throw a
 * MailDeliveryError and the caller leaves the step unsent for a later tick.
 */
export async function sendWithRetry(
  adapter: MailAdapter,
  email: OutboundEmail,
  options: RetryOptions = {},
): Promise<MailSendResult> {
  const maxAttempts = normalizeMaxAttempts(options.maxAttempts);
  const baseDelayMs = normalizeBaseDelayMs(options.baseDelayMs);
  const sleep = options.sleep ?? defaultSleep;

  let attempt = 0;
  let lastError: unknown;

  while (attempt < maxAttempts) {
    attempt += 1;
    try {
      return await adapter.sendOutbound(email);
    } catch (error) {
      lastError = error;
      const transient = isTransientMailError(error);
      if (!transient || attempt >= maxAttempts) {
        throw new MailDeliveryError(
          `Delivery failed after ${attempt} attempt(s) (${transient ? "transient" : "permanent"}): ${describeError(error)}`,
          {
            attempts: attempt,
            transient,
            code: getErrorCode(error),
            responseCode: getResponseCode(error),
            cause: error,
          },
        );
      }
      const delayMs = Math.round(baseDelayMs * 2 ** (attempt - 1));
      if (delayMs > 0) await sleep(delayMs);
    }
  }

  throw new MailDeliveryError(
    `Delivery failed: ${describeError(lastError)}`,
    {
      attempts: attempt,
      transient: false,
      code: getErrorCode(lastError),
      responseCode: getResponseCode(lastError),
      cause: lastError,
    },
  );
}
