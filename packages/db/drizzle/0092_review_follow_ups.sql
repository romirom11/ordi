ALTER TABLE "git_pull_requests" ADD COLUMN "decision_asked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "round" integer;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "start_sha" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "waiting_comment_id" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "sent_by" text;--> statement-breakpoint
ALTER TABLE "pull_request_reviews" ADD COLUMN "follow_up" text;--> statement-breakpoint
ALTER TABLE "pull_request_reviews" ADD COLUMN "follow_up_reason" text;--> statement-breakpoint
ALTER TABLE "pull_request_reviews" ADD COLUMN "follow_up_run_id" text;--> statement-breakpoint
ALTER TABLE "pull_request_reviews" ADD COLUMN "follow_up_asked_by" text;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_runs_pull_request_round_idx" ON "agent_runs" USING btree ("pull_request_id","round") WHERE round is not null;--> statement-breakpoint
CREATE INDEX "pull_request_reviews_waiting_idx" ON "pull_request_reviews" USING btree ("pull_request_id") WHERE follow_up = 'waiting';--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_follow_up_check" CHECK (
    "agent_runs"."trigger" not in ('review', 'ci') or ("agent_runs"."subject" = 'task' and "agent_runs"."pull_request_id" is not null and "agent_runs"."requested_by" is null));