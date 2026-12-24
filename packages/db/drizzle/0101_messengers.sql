CREATE TABLE "messenger_connections" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"token" text,
	"bot_id" text NOT NULL,
	"bot_username" text DEFAULT '' NOT NULL,
	"bot_name" text DEFAULT '' NOT NULL,
	"mode" text DEFAULT 'polling' NOT NULL,
	"webhook_secret_hash" text,
	"health" text DEFAULT 'ok' NOT NULL,
	"last_error" text,
	"last_error_at" timestamp with time zone,
	"last_seen_at" timestamp with time zone,
	"update_offset" bigint DEFAULT 0 NOT NULL,
	"lease_owner" text,
	"lease_until" timestamp with time zone,
	"connected_by" text,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "messenger_link_codes" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"user_id" text NOT NULL,
	"code_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "messenger_links" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"bot_id" text NOT NULL,
	"user_id" text NOT NULL,
	"external_user_id" text NOT NULL,
	"chat_id" text NOT NULL,
	"name" text DEFAULT '' NOT NULL,
	"username" text,
	"conversation_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "messenger_messages" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"bot_id" text NOT NULL,
	"chat_id" text NOT NULL,
	"link_id" text,
	"key" text NOT NULL,
	"kind" text DEFAULT 'note' NOT NULL,
	"conversation_id" text,
	"run_id" text,
	"part" integer DEFAULT 0 NOT NULL,
	"body" jsonb,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"external_message_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "messenger_updates" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"bot_id" text NOT NULL,
	"update_id" text NOT NULL,
	"external_user_id" text NOT NULL,
	"chat_id" text NOT NULL,
	"body" jsonb,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"handled_at" timestamp with time zone,
	"outcome" text,
	"attempts" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "api_tokens" ADD COLUMN "restriction" text;--> statement-breakpoint
ALTER TABLE "assistant_conversations" ADD COLUMN "channel" text;--> statement-breakpoint
ALTER TABLE "assistant_conversations" ADD COLUMN "channel_detached_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "assistant_settings" ADD COLUMN "messenger_amounts" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "messenger_link_codes" ADD CONSTRAINT "messenger_link_codes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messenger_links" ADD CONSTRAINT "messenger_links_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messenger_links" ADD CONSTRAINT "messenger_links_conversation_id_assistant_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."assistant_conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messenger_messages" ADD CONSTRAINT "messenger_messages_link_id_messenger_links_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."messenger_links"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messenger_messages" ADD CONSTRAINT "messenger_messages_conversation_id_assistant_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."assistant_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "messenger_connections_provider_idx" ON "messenger_connections" USING btree ("provider");--> statement-breakpoint
CREATE UNIQUE INDEX "messenger_link_codes_hash_idx" ON "messenger_link_codes" USING btree ("code_hash");--> statement-breakpoint
CREATE INDEX "messenger_link_codes_user_idx" ON "messenger_link_codes" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "messenger_links_account_idx" ON "messenger_links" USING btree ("provider","external_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "messenger_links_person_idx" ON "messenger_links" USING btree ("provider","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "messenger_messages_key_idx" ON "messenger_messages" USING btree ("provider","chat_id","key");--> statement-breakpoint
CREATE INDEX "messenger_messages_open_idx" ON "messenger_messages" USING btree ("next_attempt_at") WHERE status in ('pending', 'sending');--> statement-breakpoint
CREATE INDEX "messenger_messages_reply_idx" ON "messenger_messages" USING btree ("link_id","external_message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "messenger_updates_update_idx" ON "messenger_updates" USING btree ("provider","bot_id","update_id");--> statement-breakpoint
CREATE INDEX "messenger_updates_open_idx" ON "messenger_updates" USING btree ("chat_id","received_at") WHERE handled_at is null;--> statement-breakpoint
CREATE INDEX "messenger_updates_account_idx" ON "messenger_updates" USING btree ("external_user_id","received_at");