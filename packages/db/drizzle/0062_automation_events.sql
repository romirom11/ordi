DROP INDEX "agent_runs_automation_active_idx";--> statement-breakpoint
ALTER TABLE "api_tokens" ADD COLUMN "run_id" text;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "origin_run_id" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "event_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_runs_automation_active_idx" ON "agent_runs" USING btree ("automation_id") WHERE automation_id is not null and event_id is null and status in ('queued', 'claimed', 'running', 'waiting_quota');