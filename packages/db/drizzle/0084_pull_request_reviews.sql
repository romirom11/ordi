CREATE TABLE "code_review_settings" (
	"project_id" text PRIMARY KEY NOT NULL,
	"agent_user_id" text,
	"review_enabled" boolean DEFAULT false NOT NULL,
	"review_enabled_at" timestamp with time zone,
	"max_changed_lines" integer DEFAULT 3000 NOT NULL,
	"monthly_budget_usd" numeric(10, 2) DEFAULT '25' NOT NULL,
	"max_run_usd" numeric(10, 2) DEFAULT '2' NOT NULL,
	"instructions" text DEFAULT '' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pull_request_reviews" (
	"id" text PRIMARY KEY NOT NULL,
	"pull_request_id" text NOT NULL,
	"project_id" text NOT NULL,
	"head_sha" text NOT NULL,
	"trigger" text NOT NULL,
	"requested_by" text,
	"agent_user_id" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"reason" text,
	"context" text,
	"run_id" text,
	"task_run_id" text,
	"snapshot" jsonb,
	"summary" text,
	"findings" jsonb,
	"comparison" jsonb,
	"post_claimed_at" timestamp with time zone,
	"post_attempts" integer DEFAULT 0 NOT NULL,
	"post_finished_at" timestamp with time zone,
	"posted_url" text,
	"forge_id" text,
	"task_commented_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_runs" DROP CONSTRAINT "agent_runs_subject_check";--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "pull_request_id" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "review_id" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "max_budget_usd" numeric(10, 2);--> statement-breakpoint
ALTER TABLE "code_review_settings" ADD CONSTRAINT "code_review_settings_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_review_settings" ADD CONSTRAINT "code_review_settings_agent_user_id_users_id_fk" FOREIGN KEY ("agent_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pull_request_reviews" ADD CONSTRAINT "pull_request_reviews_pull_request_id_git_pull_requests_id_fk" FOREIGN KEY ("pull_request_id") REFERENCES "public"."git_pull_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pull_request_reviews" ADD CONSTRAINT "pull_request_reviews_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pull_request_reviews" ADD CONSTRAINT "pull_request_reviews_agent_user_id_users_id_fk" FOREIGN KEY ("agent_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "pull_request_reviews_active_idx" ON "pull_request_reviews" USING btree ("pull_request_id") WHERE status in ('queued', 'running');--> statement-breakpoint
CREATE INDEX "pull_request_reviews_pr_idx" ON "pull_request_reviews" USING btree ("pull_request_id","created_at");--> statement-breakpoint
CREATE INDEX "pull_request_reviews_project_idx" ON "pull_request_reviews" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_runs_review_active_idx" ON "agent_runs" USING btree ("review_id") WHERE review_id is not null and status in ('queued', 'claimed', 'running', 'waiting_quota');--> statement-breakpoint
CREATE INDEX "agent_runs_pull_request_idx" ON "agent_runs" USING btree ("pull_request_id","created_at") WHERE pull_request_id is not null;--> statement-breakpoint
CREATE INDEX "agent_runs_review_cost_idx" ON "agent_runs" USING btree ("project_id","created_at") WHERE subject = 'pull_request';--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_subject_check" CHECK (
    ("agent_runs"."subject" = 'task' and "agent_runs"."task_id" is not null and "agent_runs"."project_id" is not null and "agent_runs"."conversation_id" is null and "agent_runs"."automation_id" is null)
    or ("agent_runs"."subject" = 'conversation' and "agent_runs"."conversation_id" is not null and "agent_runs"."task_id" is null and "agent_runs"."automation_id" is null)
    or ("agent_runs"."subject" = 'automation' and "agent_runs"."automation_id" is not null and "agent_runs"."task_id" is null and "agent_runs"."conversation_id" is null)
    or ("agent_runs"."subject" = 'pull_request' and "agent_runs"."pull_request_id" is not null and "agent_runs"."project_id" is not null and "agent_runs"."task_id" is null and "agent_runs"."conversation_id" is null and "agent_runs"."automation_id" is null));