DROP INDEX "agent_runs_automation_active_idx";--> statement-breakpoint
ALTER TABLE "api_tokens" ADD COLUMN "run_id" text;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "origin_run_id" text;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "overdue_announced_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "event_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_runs_automation_active_idx" ON "agent_runs" USING btree ("automation_id") WHERE automation_id is not null and event_id is null and status in ('queued', 'claimed', 'running', 'waiting_quota');--> statement-breakpoint
-- The tokens of runs still going: their requests carry the run from now on (R41).
UPDATE "api_tokens" SET "run_id" = "agent_runs"."id" FROM "agent_runs" WHERE "agent_runs"."token_id" = "api_tokens"."id" AND "agent_runs"."status" IN ('queued', 'claimed', 'running', 'waiting_quota') AND "api_tokens"."run_id" IS NULL;--> statement-breakpoint
-- Invoices overdue already: their spell began before the overdue sweep, which announces only the ones that start after it.
UPDATE "invoices" SET "overdue_announced_at" = now() WHERE "status" IN ('sent', 'viewed', 'partially_paid') AND "due_date" IS NOT NULL AND "due_date" < to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD');
