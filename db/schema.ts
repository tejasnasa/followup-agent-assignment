import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import {
  ACTORS,
  ATTENTION_REASONS,
  EMAIL_DIRECTIONS,
  INBOUND_SOURCES,
  INVOICE_STATUSES,
  MATCH_BASES,
  PROMISE_STATES,
  REPLY_CLASSIFICATIONS,
  REPLY_MATCH_ROLES,
  REPLY_MATCH_STATUSES,
  RUN_STATUSES,
  type Actor,
  type AttentionReason,
  type EmailDirection,
  type InboundSource,
  type InvoiceStatus,
  type MatchBasis,
  type PromiseState,
  type ReplyClassification,
  type ReplyMatchRole,
  type ReplyMatchStatus,
  type RunStatus,
} from "../lib/domain";

/** Build a `column IN ('a', 'b')` check from our TS constants. */
function oneOf(column: string, values: readonly string[]) {
  const literals = values.map((value) => `'${value.replaceAll("'", "''")}'`).join(", ");
  return sql.raw(`${column} in (${literals})`);
}

const createdAt = () =>
  timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow();

// ---------------------------------------------------------------------------
// invoices
// ---------------------------------------------------------------------------

export const invoices = pgTable(
  "invoices",
  {
    id: serial("id").primaryKey(),
    invoiceNo: text("invoice_no").notNull(),
    customerName: text("customer_name").notNull(),
    contactName: text("contact_name").notNull(),
    /** Test inbox / alias actually used for outbound mail — never example.com. */
    contactEmail: text("contact_email").notNull(),
    invoiceDate: date("invoice_date", { mode: "string" }).notNull(),
    dueDate: date("due_date", { mode: "string" }).notNull(),
    /** Whole rupees, matching invoices.csv (Indian grouping applied only on render). */
    amountInr: bigint("amount_inr", { mode: "number" }).notNull(),
    status: text("status").$type<InvoiceStatus>().notNull().default("new"),
    attentionReason: text("attention_reason").$type<AttentionReason>(),
    chaseStartedAt: timestamp("chase_started_at", { withTimezone: true, mode: "date" }),
    attachedAt: timestamp("attached_at", { withTimezone: true, mode: "date" }),
    closedNote: text("closed_note"),
    /**
     * Set by a workspace "resume chasing" action. The scheduler sends the next
     * unsent step immediately, or — if every step was already sent — a fresh
     * final notice after a short delay. Cleared once that send happens.
     */
    resumeRequestedAt: timestamp("resume_requested_at", { withTimezone: true, mode: "date" }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("invoices_invoice_no_uq").on(t.invoiceNo),
    index("invoices_customer_idx").on(t.customerName),
    index("invoices_status_idx").on(t.status),
    index("invoices_attention_idx").on(t.attentionReason),
    check("invoices_status_ck", oneOf("status", INVOICE_STATUSES)),
    check(
      "invoices_attention_reason_ck",
      sql`attention_reason is null or ${oneOf("attention_reason", ATTENTION_REASONS)}`,
    ),
    check("invoices_amount_positive_ck", sql`amount_inr > 0`),
    check("invoices_due_after_invoice_ck", sql`due_date >= invoice_date`),
    check(
      "invoices_attached_needs_reason_ck",
      sql`(attention_reason is null) = (attached_at is null)`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// playbook_steps — seeded from data/playbook.json, never hardcoded
// ---------------------------------------------------------------------------

export const playbookSteps = pgTable(
  "playbook_steps",
  {
    step: integer("step").primaryKey(),
    name: text("name").notNull(),
    day: integer("day").notNull(),
    subject: text("subject").notNull(),
    body: text("body").notNull(),
  },
  () => [
    check("playbook_steps_step_positive_ck", sql`step > 0`),
    check("playbook_steps_day_non_negative_ck", sql`day >= 0`),
  ],
);

// ---------------------------------------------------------------------------
// email_messages — one thread per invoice; both outbound and inbound mail
// ---------------------------------------------------------------------------

export const emailMessages = pgTable(
  "email_messages",
  {
    id: serial("id").primaryKey(),
    /**
     * Outbound mail always belongs to one invoice. Inbound mail is linked
     * through `reply_matches` (many-to-many); this column holds the primary
     * matched invoice for convenience, or null when unmatched / awaiting the
     * classifier.
     */
    invoiceId: integer("invoice_id").references(() => invoices.id, {
      onDelete: "cascade",
    }),
    direction: text("direction").$type<EmailDirection>().notNull(),
    /** Playbook step number for outbound mail; null for inbound. */
    stepNo: integer("step_no"),
    messageId: text("message_id"),
    inReplyTo: text("in_reply_to"),
    references: text("references"),
    fromAddr: text("from_addr").notNull(),
    toAddr: text("to_addr").notNull(),
    subject: text("subject").notNull(),
    body: text("body").notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true, mode: "date" }),
    receivedAt: timestamp("received_at", { withTimezone: true, mode: "date" }),
    /** IMAP UID (inbox-specific); dedupe is ultimately keyed on message_id. */
    uid: integer("uid"),
    /** Inbound provenance only; null for outbound rows. */
    source: text("source").$type<InboundSource>(),
    /** Raw RFC822 source as fetched/injected, kept for audit/reparse. */
    rawMessage: text("raw_message"),
    /** Inbound matching outcome; null for outbound rows. */
    matchStatus: text("match_status").$type<ReplyMatchStatus>(),
    matchBasis: text("match_basis").$type<MatchBasis>(),
    matchReason: text("match_reason"),
    createdAt: createdAt(),
  },
  (t) => [
    index("email_messages_invoice_idx").on(t.invoiceId),
    uniqueIndex("email_messages_message_id_uq").on(t.messageId),
    // IMAP UID is unique per mailbox; synthetic/sim messages use their own source.
    uniqueIndex("email_messages_source_uid_uq")
      .on(t.source, t.uid)
      .where(sql`uid is not null`),
    index("email_messages_in_reply_to_idx").on(t.inReplyTo),
    index("email_messages_uid_idx").on(t.uid),
    index("email_messages_match_status_idx").on(t.matchStatus),
    check("email_messages_direction_ck", oneOf("direction", EMAIL_DIRECTIONS)),
    check("email_messages_source_ck", sql`source is null or ${oneOf("source", INBOUND_SOURCES)}`),
    check(
      "email_messages_match_status_ck",
      sql`match_status is null or ${oneOf("match_status", REPLY_MATCH_STATUSES)}`,
    ),
    check(
      "email_messages_match_basis_ck",
      sql`match_basis is null or ${oneOf("match_basis", MATCH_BASES)}`,
    ),
    check("email_messages_step_no_ck", sql`step_no is null or step_no > 0`),
    check(
      "email_messages_direction_timestamps_ck",
      sql`(direction = 'out' and sent_at is not null and step_no is not null)
          or (direction = 'in' and received_at is not null)`,
    ),
    check(
      "email_messages_outbound_invoice_ck",
      sql`direction <> 'out' or invoice_id is not null`,
    ),
    check(
      "email_messages_inbound_match_ck",
      sql`direction <> 'in' or (source is not null and match_status is not null)`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// reply_matches — links one inbound reply to one or many invoices
// ---------------------------------------------------------------------------

export const replyMatches = pgTable(
  "reply_matches",
  {
    id: serial("id").primaryKey(),
    replyId: integer("reply_id")
      .notNull()
      .references(() => emailMessages.id, { onDelete: "cascade" }),
    invoiceId: integer("invoice_id")
      .notNull()
      .references(() => invoices.id, { onDelete: "cascade" }),
    /** `matched` is a decision; `candidate` awaits the Phase 5 classifier. */
    role: text("role").$type<ReplyMatchRole>().notNull().default("matched"),
    basis: text("basis").$type<MatchBasis>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("reply_matches_reply_invoice_uq").on(t.replyId, t.invoiceId),
    index("reply_matches_invoice_idx").on(t.invoiceId),
    index("reply_matches_reply_idx").on(t.replyId),
    check("reply_matches_role_ck", oneOf("role", REPLY_MATCH_ROLES)),
    check("reply_matches_basis_ck", oneOf("basis", MATCH_BASES)),
  ],
);

// ---------------------------------------------------------------------------
// reply_analysis — one classification per inbound message
// ---------------------------------------------------------------------------

export const replyAnalysis = pgTable(
  "reply_analysis",
  {
    replyId: integer("reply_id")
      .primaryKey()
      .references(() => emailMessages.id, { onDelete: "cascade" }),
    classification: text("classification").$type<ReplyClassification>().notNull(),
    confidence: real("confidence").notNull(),
    promisedDateRaw: text("promised_date_raw"),
    /** Resolved deterministically from promised_date_raw, in IST. */
    promisedDate: date("promised_date", { mode: "string" }),
    /** True when the promise is a vague window (mid-month, this/next week). */
    promisedDateApproximate: boolean("promised_date_approximate").notNull().default(false),
    promisedAmountInr: bigint("promised_amount_inr", { mode: "number" }),
    paidClaimedAmountInr: bigint("paid_claimed_amount_inr", { mode: "number" }),
    /** Invoice numbers the reply was matched to. */
    matchedInvoicesJson: jsonb("matched_invoices_json")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    reasonText: text("reason_text"),
    secondarySignalsJson: jsonb("secondary_signals_json")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    quotedEvidence: text("quoted_evidence"),
    /** Low-confidence / schema / provider fallback: flag for human review. */
    needsReview: boolean("needs_review").notNull().default(false),
    modelRawJson: jsonb("model_raw_json").$type<unknown>(),
    createdAt: createdAt(),
  },
  () => [
    check("reply_analysis_classification_ck", oneOf("classification", REPLY_CLASSIFICATIONS)),
    check(
      "reply_analysis_confidence_ck",
      sql`confidence >= 0 and confidence <= 1`,
    ),
    check(
      "reply_analysis_amounts_non_negative_ck",
      sql`(promised_amount_inr is null or promised_amount_inr >= 0)
          and (paid_claimed_amount_inr is null or paid_claimed_amount_inr >= 0)`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// promise_schedule — re-check after a promised payment date
// ---------------------------------------------------------------------------

export const promiseSchedule = pgTable(
  "promise_schedule",
  {
    id: serial("id").primaryKey(),
    invoiceId: integer("invoice_id")
      .notNull()
      .references(() => invoices.id, { onDelete: "cascade" }),
    promisedDate: date("promised_date", { mode: "string" }),
    promisedAmountInr: bigint("promised_amount_inr", { mode: "number" }),
    /** promised_date 09:00 IST (or the chase-for-date time when no date was given). */
    alertAt: timestamp("alert_at", { withTimezone: true, mode: "date" }).notNull(),
    state: text("state").$type<PromiseState>().notNull().default("active"),
    createdAt: createdAt(),
  },
  (t) => [
    index("promise_schedule_invoice_idx").on(t.invoiceId),
    index("promise_schedule_due_idx").on(t.state, t.alertAt),
    check("promise_schedule_state_ck", oneOf("state", PROMISE_STATES)),
    check(
      "promise_schedule_amount_non_negative_ck",
      sql`promised_amount_inr is null or promised_amount_inr >= 0`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// activity_log — everything the agent or a human did, with a reason
// ---------------------------------------------------------------------------

export const activityLog = pgTable(
  "activity_log",
  {
    id: serial("id").primaryKey(),
    virtualTs: timestamp("virtual_ts", { withTimezone: true, mode: "date" }).notNull(),
    realTs: timestamp("real_ts", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    invoiceId: integer("invoice_id").references(() => invoices.id, {
      onDelete: "set null",
    }),
    actor: text("actor").$type<Actor>().notNull(),
    eventType: text("event_type").notNull(),
    summary: text("summary").notNull(),
    reason: text("reason"),
    metadataJson: jsonb("metadata_json").$type<Record<string, unknown>>(),
  },
  (t) => [
    index("activity_log_invoice_idx").on(t.invoiceId),
    index("activity_log_virtual_ts_idx").on(t.virtualTs),
    index("activity_log_event_type_idx").on(t.eventType),
    check("activity_log_actor_ck", oneOf("actor", ACTORS)),
  ],
);

// ---------------------------------------------------------------------------
// runs — one acceleratable virtual-clock run; reset marks old runs
// ---------------------------------------------------------------------------

export const runs = pgTable(
  "runs",
  {
    id: serial("id").primaryKey(),
    startedAtReal: timestamp("started_at_real", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    /** Virtual seconds per real second, e.g. 2880 = one virtual day per 30s. */
    timeScale: doublePrecision("time_scale").notNull(),
    /**
     * Added to the virtual clock when the admin fast-forwards or changes
     * time_scale, so the virtual clock never jumps unexpectedly on a speed change.
     */
    virtualOffsetSeconds: doublePrecision("virtual_offset_seconds").notNull().default(0),
    status: text("status").$type<RunStatus>().notNull().default("active"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("runs_single_active_uq")
      .on(t.status)
      .where(sql`status = 'active'`),
    check("runs_status_ck", oneOf("status", RUN_STATUSES)),
    check("runs_time_scale_positive_ck", sql`time_scale > 0`),
  ],
);

export type Invoice = typeof invoices.$inferSelect;
export type NewInvoice = typeof invoices.$inferInsert;
export type PlaybookStep = typeof playbookSteps.$inferSelect;
export type NewPlaybookStep = typeof playbookSteps.$inferInsert;
export type EmailMessage = typeof emailMessages.$inferSelect;
export type NewEmailMessage = typeof emailMessages.$inferInsert;
export type ReplyMatch = typeof replyMatches.$inferSelect;
export type NewReplyMatch = typeof replyMatches.$inferInsert;
export type ReplyAnalysis = typeof replyAnalysis.$inferSelect;
export type NewReplyAnalysis = typeof replyAnalysis.$inferInsert;
export type PromiseSchedule = typeof promiseSchedule.$inferSelect;
export type NewPromiseSchedule = typeof promiseSchedule.$inferInsert;
export type ActivityLogEntry = typeof activityLog.$inferSelect;
export type NewActivityLogEntry = typeof activityLog.$inferInsert;
export type Run = typeof runs.$inferSelect;
export type NewRun = typeof runs.$inferInsert;
