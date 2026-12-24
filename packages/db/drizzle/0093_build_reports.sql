CREATE TABLE "pull_request_builds" (
	"id" text PRIMARY KEY NOT NULL,
	"pull_request_id" text NOT NULL,
	"project_id" text NOT NULL,
	"head_sha" text NOT NULL,
	"status" text DEFAULT 'waiting' NOT NULL,
	"reason" text,
	"due_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"agent_user_id" text,
	"run_id" text,
	"checks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"snapshot" jsonb,
	"report" jsonb,
	"task_commented_at" timestamp with time zone,
	"follow_up" text,
	"follow_up_reason" text,
	"follow_up_run_id" text,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "build_id" text;--> statement-breakpoint
ALTER TABLE "code_review_settings" ADD COLUMN "ci_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "code_review_settings" ADD COLUMN "ci_enabled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pull_request_builds" ADD CONSTRAINT "pull_request_builds_pull_request_id_git_pull_requests_id_fk" FOREIGN KEY ("pull_request_id") REFERENCES "public"."git_pull_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pull_request_builds" ADD CONSTRAINT "pull_request_builds_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pull_request_builds" ADD CONSTRAINT "pull_request_builds_agent_user_id_users_id_fk" FOREIGN KEY ("agent_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "pull_request_builds_commit_idx" ON "pull_request_builds" USING btree ("pull_request_id","head_sha");--> statement-breakpoint
CREATE INDEX "pull_request_builds_project_idx" ON "pull_request_builds" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "pull_request_builds_open_idx" ON "pull_request_builds" USING btree ("due_at") WHERE status in ('waiting', 'queued', 'running');--> statement-breakpoint
CREATE UNIQUE INDEX "agent_runs_build_active_idx" ON "agent_runs" USING btree ("build_id") WHERE build_id is not null and status in ('queued', 'claimed', 'running', 'waiting_quota');