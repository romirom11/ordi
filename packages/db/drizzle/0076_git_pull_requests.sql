CREATE TABLE "git_failed_commits" (
	"repository_id" text NOT NULL,
	"sha" text NOT NULL,
	"failed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "git_failed_commits_repository_id_sha_pk" PRIMARY KEY("repository_id","sha")
);
--> statement-breakpoint
CREATE TABLE "git_pull_request_tasks" (
	"pull_request_id" text NOT NULL,
	"task_id" text NOT NULL,
	CONSTRAINT "git_pull_request_tasks_pull_request_id_task_id_pk" PRIMARY KEY("pull_request_id","task_id")
);
--> statement-breakpoint
CREATE TABLE "git_pull_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"repository_id" text NOT NULL,
	"number" integer NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"url" text DEFAULT '' NOT NULL,
	"state" text DEFAULT 'open' NOT NULL,
	"draft" boolean DEFAULT false NOT NULL,
	"head_ref" text NOT NULL,
	"head_sha" text NOT NULL,
	"head_repo" text,
	"is_fork" boolean DEFAULT false NOT NULL,
	"repo_public" boolean,
	"base_ref" text,
	"author_login" text,
	"author_id" text,
	"head_run_id" text,
	"opened_run_id" text,
	"opened_announced_at" timestamp with time zone,
	"ci_failed_sha" text,
	"forge_updated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "head_sha" text;--> statement-breakpoint
ALTER TABLE "git_failed_commits" ADD CONSTRAINT "git_failed_commits_repository_id_git_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."git_repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "git_pull_request_tasks" ADD CONSTRAINT "git_pull_request_tasks_pull_request_id_git_pull_requests_id_fk" FOREIGN KEY ("pull_request_id") REFERENCES "public"."git_pull_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "git_pull_request_tasks" ADD CONSTRAINT "git_pull_request_tasks_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "git_pull_requests" ADD CONSTRAINT "git_pull_requests_repository_id_git_repositories_id_fk" FOREIGN KEY ("repository_id") REFERENCES "public"."git_repositories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "git_failed_commits_failed_at_idx" ON "git_failed_commits" USING btree ("failed_at");--> statement-breakpoint
CREATE INDEX "git_pull_request_tasks_task_idx" ON "git_pull_request_tasks" USING btree ("task_id");--> statement-breakpoint
CREATE UNIQUE INDEX "git_pull_requests_repo_number_idx" ON "git_pull_requests" USING btree ("repository_id","number");--> statement-breakpoint
CREATE INDEX "git_pull_requests_repo_head_idx" ON "git_pull_requests" USING btree ("repository_id","head_sha");--> statement-breakpoint
CREATE INDEX "agent_runs_head_sha_idx" ON "agent_runs" USING btree ("head_sha") WHERE head_sha is not null;