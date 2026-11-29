CREATE TABLE "agent_proposals" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text,
	"agent_user_id" text NOT NULL,
	"subject" text,
	"task_id" text,
	"conversation_id" text,
	"automation_id" text,
	"tool" text NOT NULL,
	"arguments" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"target_id" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"waiting_on" text,
	"decided_by" text,
	"decided_at" timestamp with time zone,
	"decline_reason" text,
	"result" text,
	"error" text,
	"executed_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "api_tokens" ADD COLUMN "purpose" text DEFAULT 'personal' NOT NULL;--> statement-breakpoint
ALTER TABLE "api_tokens" ADD COLUMN "confirm_policy" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_profiles" ADD COLUMN "confirm_irreversible" boolean DEFAULT true NOT NULL;--> statement-breakpoint
-- Tokens agent runs were given before the column existed are run tokens. Their
-- confirm policy stays 'none': a run already going finishes as it started.
UPDATE "api_tokens" SET "purpose" = 'run' WHERE "id" IN (SELECT "token_id" FROM "agent_runs" WHERE "token_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "agent_proposals" ADD CONSTRAINT "agent_proposals_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_proposals" ADD CONSTRAINT "agent_proposals_agent_user_id_users_id_fk" FOREIGN KEY ("agent_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_proposals" ADD CONSTRAINT "agent_proposals_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_proposals" ADD CONSTRAINT "agent_proposals_waiting_on_users_id_fk" FOREIGN KEY ("waiting_on") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_proposals" ADD CONSTRAINT "agent_proposals_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_proposals_waiting_idx" ON "agent_proposals" USING btree ("waiting_on","created_at") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX "agent_proposals_task_idx" ON "agent_proposals" USING btree ("task_id","created_at") WHERE task_id is not null;--> statement-breakpoint
CREATE INDEX "agent_proposals_pending_expiry_idx" ON "agent_proposals" USING btree ("expires_at") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX "agent_proposals_unfinished_idx" ON "agent_proposals" USING btree ("decided_at") WHERE status = 'approved' and executed_at is null;