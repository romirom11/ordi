CREATE TABLE "assistant_conversations" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"title_source" text DEFAULT 'auto' NOT NULL,
	"session_id" text,
	"last_message_at" timestamp with time zone DEFAULT now() NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "assistant_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"conversation_id" text NOT NULL,
	"role" text NOT NULL,
	"text" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'sent' NOT NULL,
	"run_id" text,
	"page" jsonb,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "assistant_settings" (
	"id" text PRIMARY KEY DEFAULT 'workspace' NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"monthly_turn_limit" integer,
	"monthly_cost_limit_usd" numeric(10, 2),
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "activity_log" ADD COLUMN "via" text;--> statement-breakpoint
ALTER TABLE "assistant_conversations" ADD CONSTRAINT "assistant_conversations_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_messages" ADD CONSTRAINT "assistant_messages_conversation_id_assistant_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."assistant_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "assistant_conversations_owner_idx" ON "assistant_conversations" USING btree ("owner_id","last_message_at");--> statement-breakpoint
CREATE INDEX "assistant_messages_conversation_idx" ON "assistant_messages" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE INDEX "assistant_messages_queued_idx" ON "assistant_messages" USING btree ("conversation_id") WHERE status = 'queued';--> statement-breakpoint
-- The ordi assistant (plan 2026-11-28-001, R17) for installs created before
-- this release; a fresh workspace gets it from the role seed. Every preset
-- role for people holds it, Guest and Agent do not; an admin removes it from
-- a role to switch the assistant off for that role.
INSERT INTO role_permissions (role_id, permission)
SELECT r.id, 'assistant.use' FROM roles r
WHERE r.key IN ('owner', 'admin', 'manager', 'sales', 'member', 'finance', 'hr')
ON CONFLICT DO NOTHING;--> statement-breakpoint
-- The workspace's assistant, off until a holder of agents.manage turns it on.
INSERT INTO assistant_settings (id) VALUES ('workspace') ON CONFLICT DO NOTHING;
