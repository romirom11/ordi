CREATE TABLE "messenger_threads" (
	"id" text PRIMARY KEY NOT NULL,
	"link_id" text NOT NULL,
	"thread_id" text NOT NULL,
	"conversation_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "suggestion_deliveries" (
	"user_id" text NOT NULL,
	"suggestion_id" text NOT NULL,
	"day" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "suggestion_deliveries_user_id_day_suggestion_id_pk" PRIMARY KEY("user_id","day","suggestion_id")
);
--> statement-breakpoint
ALTER TABLE "slack_connections" ADD COLUMN "app_id" text;--> statement-breakpoint
ALTER TABLE "slack_connections" ADD COLUMN "messages_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slack_connections" ADD COLUMN "presses_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "messenger_messages" ADD COLUMN "thread_id" text;--> statement-breakpoint
ALTER TABLE "messenger_updates" ADD COLUMN "place" numeric;--> statement-breakpoint
ALTER TABLE "messenger_threads" ADD CONSTRAINT "messenger_threads_link_id_messenger_links_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."messenger_links"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messenger_threads" ADD CONSTRAINT "messenger_threads_conversation_id_assistant_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."assistant_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "suggestion_deliveries" ADD CONSTRAINT "suggestion_deliveries_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "suggestion_deliveries" ADD CONSTRAINT "suggestion_deliveries_suggestion_id_suggestions_id_fk" FOREIGN KEY ("suggestion_id") REFERENCES "public"."suggestions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "messenger_threads_thread_idx" ON "messenger_threads" USING btree ("link_id","thread_id");--> statement-breakpoint
CREATE INDEX "suggestion_deliveries_suggestion_idx" ON "suggestion_deliveries" USING btree ("suggestion_id");