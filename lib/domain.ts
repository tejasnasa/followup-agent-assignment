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

/** Where an inbound reply came from: real IMAP or the simulator endpoint/CLI. */
export const INBOUND_SOURCES = ["imap", "sim"] as const;
export type InboundSource = (typeof INBOUND_SOURCES)[number];

/** Outcome of matching an inbound reply to invoices (Phase 4). */
export const REPLY_MATCH_STATUSES = ["matched", "needs_classifier", "unmatched"] as const;
export type ReplyMatchStatus = (typeof REPLY_MATCH_STATUSES)[number];

/** A reply can be decisively linked, or hold candidate links awaiting the classifier. */
export const REPLY_MATCH_ROLES = ["matched", "candidate"] as const;
export type ReplyMatchRole = (typeof REPLY_MATCH_ROLES)[number];

export const MATCH_BASES = [
  "thread",
  "invoice_number",
  "quoted_thread",
  "sender_single_open",
  "sender_candidates",
  "classifier",
  "manual",
] as const;
export type MatchBasis = (typeof MATCH_BASES)[number];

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
