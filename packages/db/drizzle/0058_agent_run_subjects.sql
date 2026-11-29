ALTER TABLE "agent_runs" ALTER COLUMN "task_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "subject" text DEFAULT 'task' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "conversation_id" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "automation_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_runs_conversation_active_idx" ON "agent_runs" USING btree ("conversation_id") WHERE conversation_id is not null and status in ('queued', 'claimed', 'running', 'waiting_quota');--> statement-breakpoint
CREATE UNIQUE INDEX "agent_runs_automation_active_idx" ON "agent_runs" USING btree ("automation_id") WHERE automation_id is not null and status in ('queued', 'claimed', 'running', 'waiting_quota');--> statement-breakpoint
CREATE INDEX "agent_runs_automation_idx" ON "agent_runs" USING btree ("automation_id","created_at") WHERE automation_id is not null;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_subject_check" CHECK (
    ("agent_runs"."subject" = 'task' and "agent_runs"."task_id" is not null and "agent_runs"."project_id" is not null and "agent_runs"."conversation_id" is null and "agent_runs"."automation_id" is null)
    or ("agent_runs"."subject" = 'conversation' and "agent_runs"."conversation_id" is not null and "agent_runs"."task_id" is null and "agent_runs"."automation_id" is null)
    or ("agent_runs"."subject" = 'automation' and "agent_runs"."automation_id" is not null and "agent_runs"."task_id" is null and "agent_runs"."conversation_id" is null));