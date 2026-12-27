CREATE TABLE "reply_matches" (
	"id" serial PRIMARY KEY NOT NULL,
	"reply_id" integer NOT NULL,
	"invoice_id" integer NOT NULL,
	"role" text DEFAULT 'matched' NOT NULL,
	"basis" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reply_matches_role_ck" CHECK (role in ('matched', 'candidate')),
	CONSTRAINT "reply_matches_basis_ck" CHECK (basis in ('thread', 'invoice_number', 'quoted_thread', 'sender_single_open', 'sender_candidates', 'classifier', 'manual'))
);
--> statement-breakpoint
ALTER TABLE "email_messages" ALTER COLUMN "invoice_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "email_messages" ADD COLUMN "source" text;--> statement-breakpoint
ALTER TABLE "email_messages" ADD COLUMN "raw_message" text;--> statement-breakpoint
ALTER TABLE "email_messages" ADD COLUMN "match_status" text;--> statement-breakpoint
ALTER TABLE "email_messages" ADD COLUMN "match_basis" text;--> statement-breakpoint
ALTER TABLE "email_messages" ADD COLUMN "match_reason" text;--> statement-breakpoint
ALTER TABLE "reply_matches" ADD CONSTRAINT "reply_matches_reply_id_email_messages_id_fk" FOREIGN KEY ("reply_id") REFERENCES "public"."email_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reply_matches" ADD CONSTRAINT "reply_matches_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "reply_matches_reply_invoice_uq" ON "reply_matches" USING btree ("reply_id","invoice_id");--> statement-breakpoint
CREATE INDEX "reply_matches_invoice_idx" ON "reply_matches" USING btree ("invoice_id");--> statement-breakpoint
CREATE INDEX "reply_matches_reply_idx" ON "reply_matches" USING btree ("reply_id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_messages_source_uid_uq" ON "email_messages" USING btree ("source","uid") WHERE uid is not null;--> statement-breakpoint
CREATE INDEX "email_messages_match_status_idx" ON "email_messages" USING btree ("match_status");--> statement-breakpoint
ALTER TABLE "email_messages" ADD CONSTRAINT "email_messages_source_ck" CHECK (source is null or source in ('imap', 'sim'));--> statement-breakpoint
ALTER TABLE "email_messages" ADD CONSTRAINT "email_messages_match_status_ck" CHECK (match_status is null or match_status in ('matched', 'needs_classifier', 'unmatched'));--> statement-breakpoint
ALTER TABLE "email_messages" ADD CONSTRAINT "email_messages_match_basis_ck" CHECK (match_basis is null or match_basis in ('thread', 'invoice_number', 'quoted_thread', 'sender_single_open', 'sender_candidates', 'classifier', 'manual'));--> statement-breakpoint
ALTER TABLE "email_messages" ADD CONSTRAINT "email_messages_outbound_invoice_ck" CHECK (direction <> 'out' or invoice_id is not null);--> statement-breakpoint
ALTER TABLE "email_messages" ADD CONSTRAINT "email_messages_inbound_match_ck" CHECK (direction <> 'in' or (source is not null and match_status is not null));