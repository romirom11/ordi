CREATE TABLE "content_publish_reminders" (
	"id" text PRIMARY KEY NOT NULL,
	"item_id" text NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"user_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "content_publish_reminders" ADD CONSTRAINT "content_publish_reminders_item_id_content_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."content_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_publish_reminders" ADD CONSTRAINT "content_publish_reminders_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "content_publish_reminders_item_time_idx" ON "content_publish_reminders" USING btree ("item_id","publish_at");