CREATE TABLE "activity_log" (
	"id" serial PRIMARY KEY NOT NULL,
	"virtual_ts" timestamp with time zone NOT NULL,
	"real_ts" timestamp with time zone DEFAULT now() NOT NULL,
	"invoice_id" integer,
	"actor" text NOT NULL,
	"event_type" text NOT NULL,
	"summary" text NOT NULL,
	"reason" text,
	"metadata_json" jsonb,
	CONSTRAINT "activity_log_actor_ck" CHECK (actor in ('agent', 'human'))
);
--> statement-breakpoint
CREATE TABLE "email_messages" (
	"id" serial PRIMARY KEY NOT NULL,
	"invoice_id" integer NOT NULL,
	"direction" text NOT NULL,
	"step_no" integer,
	"message_id" text,
	"in_reply_to" text,
	"references" text,
	"from_addr" text NOT NULL,
	"to_addr" text NOT NULL,
	"subject" text NOT NULL,
	"body" text NOT NULL,
	"sent_at" timestamp with time zone,
	"received_at" timestamp with time zone,
	"uid" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_messages_direction_ck" CHECK (direction in ('out', 'in')),
	CONSTRAINT "email_messages_step_no_ck" CHECK (step_no is null or step_no > 0),
	CONSTRAINT "email_messages_direction_timestamps_ck" CHECK ((direction = 'out' and sent_at is not null and step_no is not null)
          or (direction = 'in' and received_at is not null))
);
--> statement-breakpoint
CREATE TABLE "invoices" (
	"id" serial PRIMARY KEY NOT NULL,
	"invoice_no" text NOT NULL,
	"customer_name" text NOT NULL,
	"contact_name" text NOT NULL,
	"contact_email" text NOT NULL,
	"invoice_date" date NOT NULL,
	"due_date" date NOT NULL,
	"amount_inr" bigint NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"attention_reason" text,
	"chase_started_at" timestamp with time zone,
	"attached_at" timestamp with time zone,
	"closed_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoices_status_ck" CHECK (status in ('new', 'chasing', 'promised', 'disputed', 'waiting_confirmation', 'paid', 'closed')),
	CONSTRAINT "invoices_attention_reason_ck" CHECK (attention_reason is null or attention_reason in ('says_paid', 'dispute', 'promise_date_passed', 'no_reply')),
	CONSTRAINT "invoices_amount_positive_ck" CHECK (amount_inr > 0),
	CONSTRAINT "invoices_due_after_invoice_ck" CHECK (due_date >= invoice_date),
	CONSTRAINT "invoices_attached_needs_reason_ck" CHECK ((attention_reason is null) = (attached_at is null))
);
--> statement-breakpoint
CREATE TABLE "playbook_steps" (
	"step" integer PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"day" integer NOT NULL,
	"subject" text NOT NULL,
	"body" text NOT NULL,
	CONSTRAINT "playbook_steps_step_positive_ck" CHECK (step > 0),
	CONSTRAINT "playbook_steps_day_non_negative_ck" CHECK (day >= 0)
);
--> statement-breakpoint
CREATE TABLE "promise_schedule" (
	"id" serial PRIMARY KEY NOT NULL,
	"invoice_id" integer NOT NULL,
	"promised_date" date,
	"promised_amount_inr" bigint,
	"alert_at" timestamp with time zone NOT NULL,
	"state" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "promise_schedule_state_ck" CHECK (state in ('active', 'met', 'alerted')),
	CONSTRAINT "promise_schedule_amount_non_negative_ck" CHECK (promised_amount_inr is null or promised_amount_inr >= 0)
);
--> statement-breakpoint
CREATE TABLE "reply_analysis" (
	"reply_id" integer PRIMARY KEY NOT NULL,
	"classification" text NOT NULL,
	"confidence" real NOT NULL,
	"promised_date_raw" text,
	"promised_date" date,
	"promised_amount_inr" bigint,
	"paid_claimed_amount_inr" bigint,
	"matched_invoices_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"reason_text" text,
	"model_raw_json" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reply_analysis_classification_ck" CHECK (classification in ('promise_to_pay', 'dispute', 'paid', 'other')),
	CONSTRAINT "reply_analysis_confidence_ck" CHECK (confidence >= 0 and confidence <= 1),
	CONSTRAINT "reply_analysis_amounts_non_negative_ck" CHECK ((promised_amount_inr is null or promised_amount_inr >= 0)
          and (paid_claimed_amount_inr is null or paid_claimed_amount_inr >= 0))
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"id" serial PRIMARY KEY NOT NULL,
	"started_at_real" timestamp with time zone DEFAULT now() NOT NULL,
	"time_scale" double precision NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runs_status_ck" CHECK (status in ('active', 'reset', 'completed')),
	CONSTRAINT "runs_time_scale_positive_ck" CHECK (time_scale > 0)
);
--> statement-breakpoint
ALTER TABLE "activity_log" ADD CONSTRAINT "activity_log_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_messages" ADD CONSTRAINT "email_messages_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "promise_schedule" ADD CONSTRAINT "promise_schedule_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reply_analysis" ADD CONSTRAINT "reply_analysis_reply_id_email_messages_id_fk" FOREIGN KEY ("reply_id") REFERENCES "public"."email_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "activity_log_invoice_idx" ON "activity_log" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "activity_log_virtual_ts_idx" ON "activity_log" USING btree ("virtual_ts");--> statement-breakpoint
CREATE INDEX "activity_log_event_type_idx" ON "activity_log" USING btree ("event_type");--> statement-breakpoint
CREATE INDEX "email_messages_invoice_idx" ON "email_messages" USING btree ("invoice_id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_messages_message_id_uq" ON "email_messages" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "email_messages_in_reply_to_idx" ON "email_messages" USING btree ("in_reply_to");--> statement-breakpoint
CREATE INDEX "email_messages_uid_idx" ON "email_messages" USING btree ("uid");--> statement-breakpoint
CREATE UNIQUE INDEX "invoices_invoice_no_uq" ON "invoices" USING btree ("invoice_no");--> statement-breakpoint
CREATE INDEX "invoices_customer_idx" ON "invoices" USING btree ("customer_name");--> statement-breakpoint
CREATE INDEX "invoices_status_idx" ON "invoices" USING btree ("status");--> statement-breakpoint
CREATE INDEX "invoices_attention_idx" ON "invoices" USING btree ("attention_reason");--> statement-breakpoint
CREATE INDEX "promise_schedule_invoice_idx" ON "promise_schedule" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "promise_schedule_due_idx" ON "promise_schedule" USING btree ("state","alert_at");--> statement-breakpoint
CREATE INDEX "runs_status_idx" ON "runs" USING btree ("status");