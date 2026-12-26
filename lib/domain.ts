/**
 * Domain vocabulary shared by the database schema, seed code and (later) the
 * scheduler, classifier and workspace UI. These constants are the single
 * source of truth for every enum-like column in Postgres.
 */

export const INVOICE_STATUSES = [
  "new",
  "chasing",
  "promised",
  "disputed",
  "waiting_confirmation",
  "paid",
  "closed",
] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export const ATTENTION_REASONS = [
  "says_paid",
  "dispute",
  "promise_date_passed",
  "no_reply",
] as const;
export type AttentionReason = (typeof ATTENTION_REASONS)[number];

export const EMAIL_DIRECTIONS = ["out", "in"] as const;
export type EmailDirection = (typeof EMAIL_DIRECTIONS)[number];

export const REPLY_CLASSIFICATIONS = [
  "promise_to_pay",
  "dispute",
  "paid",
  "other",
] as const;
export type ReplyClassification = (typeof REPLY_CLASSIFICATIONS)[number];

export const PROMISE_STATES = ["active", "met", "alerted"] as const;
export type PromiseState = (typeof PROMISE_STATES)[number];

export const ACTORS = ["agent", "human"] as const;
export type Actor = (typeof ACTORS)[number];

export const RUN_STATUSES = ["active", "reset", "completed"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
