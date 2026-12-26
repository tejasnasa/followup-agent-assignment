DROP INDEX "runs_status_idx";--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "resume_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "virtual_offset_seconds" double precision DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "runs_single_active_uq" ON "runs" USING btree ("status") WHERE status = 'active';