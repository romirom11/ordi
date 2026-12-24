ALTER TABLE "agent_runs" ADD COLUMN "origin_run_id" text;--> statement-breakpoint
ALTER TABLE "agent_automations" ADD COLUMN "created_via" text;--> statement-breakpoint
ALTER TABLE "agent_automations" ADD COLUMN "changed_via" text;