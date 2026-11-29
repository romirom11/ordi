CREATE TABLE "agent_automation_skips" (
	"automation_id" text NOT NULL,
	"hour" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "agent_automation_skips_automation_id_hour_reason_pk" PRIMARY KEY("automation_id","hour","reason")
);
--> statement-breakpoint
CREATE TABLE "agent_automations" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"owner_id" text NOT NULL,
	"run_as" text NOT NULL,
	"agent_user_id" text,
	"instruction" text NOT NULL,
	"trigger" jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"max_turns" integer DEFAULT 30 NOT NULL,
	"max_run_minutes" integer DEFAULT 10 NOT NULL,
	"max_runs_per_hour" integer DEFAULT 10 NOT NULL,
	"notify" text DEFAULT 'always' NOT NULL,
	"next_run_at" timestamp with time zone,
	"last_run_id" text,
	"last_run_status" text,
	"last_run_at" timestamp with time zone,
	"stopped_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "timezone" text DEFAULT 'Europe/Kyiv' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_automation_skips" ADD CONSTRAINT "agent_automation_skips_automation_id_agent_automations_id_fk" FOREIGN KEY ("automation_id") REFERENCES "public"."agent_automations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_automations" ADD CONSTRAINT "agent_automations_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_automations" ADD CONSTRAINT "agent_automations_agent_user_id_users_id_fk" FOREIGN KEY ("agent_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_automations_due_idx" ON "agent_automations" USING btree ("next_run_at") WHERE enabled and next_run_at is not null;--> statement-breakpoint
CREATE INDEX "agent_automations_owner_idx" ON "agent_automations" USING btree ("owner_id");