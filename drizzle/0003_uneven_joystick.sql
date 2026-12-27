ALTER TABLE "reply_analysis" ADD COLUMN "promised_date_approximate" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "reply_analysis" ADD COLUMN "secondary_signals_json" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "reply_analysis" ADD COLUMN "quoted_evidence" text;--> statement-breakpoint
ALTER TABLE "reply_analysis" ADD COLUMN "needs_review" boolean DEFAULT false NOT NULL;