CREATE TABLE "suggestions" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"subject_key" text NOT NULL,
	"user_id" text NOT NULL,
	"project_id" text,
	"project_role" text DEFAULT 'viewer' NOT NULL,
	"permissions" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"facts" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"fingerprint" text NOT NULL,
	"score" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"edits" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"shown_on" text,
	"shown_days" integer DEFAULT 0 NOT NULL,
	"offered_at" timestamp with time zone,
	"seen_at" timestamp with time zone,
	"snoozed_until" timestamp with time zone,
	"decided_at" timestamp with time zone,
	"action" text,
	"outcome" text,
	"result" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "suggestion_settings" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "suggestion_settings" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "suggestions" ADD CONSTRAINT "suggestions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "suggestions_live_idx" ON "suggestions" USING btree ("kind","subject_key") WHERE status in ('open', 'snoozed');--> statement-breakpoint
CREATE INDEX "suggestions_user_idx" ON "suggestions" USING btree ("user_id","status");--> statement-breakpoint
CREATE INDEX "suggestions_user_day_idx" ON "suggestions" USING btree ("user_id","shown_on") WHERE shown_on is not null;--> statement-breakpoint
CREATE INDEX "suggestions_decided_idx" ON "suggestions" USING btree ("kind","subject_key","decided_at") WHERE status in ('accepted', 'dismissed');