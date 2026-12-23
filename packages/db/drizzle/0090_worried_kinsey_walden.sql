CREATE TABLE "content_channels" (
	"account_id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"token" text,
	"chat_id" text NOT NULL,
	"title" text NOT NULL,
	"username" text,
	"bot_username" text NOT NULL,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"connected_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "content_deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"approval_id" text NOT NULL,
	"item_id" text NOT NULL,
	"account_id" text NOT NULL,
	"chat_id" text NOT NULL,
	"status" text DEFAULT 'sending' NOT NULL,
	"sent" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"steps" integer DEFAULT 0 NOT NULL,
	"sending_step" integer,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"error" text,
	"lease" text,
	"leased_at" timestamp with time zone,
	"started_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "content_channels" ADD CONSTRAINT "content_channels_account_id_content_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."content_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_channels" ADD CONSTRAINT "content_channels_connected_by_users_id_fk" FOREIGN KEY ("connected_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_deliveries" ADD CONSTRAINT "content_deliveries_approval_id_content_item_approvals_id_fk" FOREIGN KEY ("approval_id") REFERENCES "public"."content_item_approvals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_deliveries" ADD CONSTRAINT "content_deliveries_item_id_content_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."content_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_deliveries" ADD CONSTRAINT "content_deliveries_account_id_content_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."content_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_deliveries" ADD CONSTRAINT "content_deliveries_started_by_users_id_fk" FOREIGN KEY ("started_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "content_deliveries_approval_idx" ON "content_deliveries" USING btree ("approval_id");--> statement-breakpoint
CREATE INDEX "content_deliveries_item_idx" ON "content_deliveries" USING btree ("item_id");--> statement-breakpoint
CREATE INDEX "content_deliveries_open_idx" ON "content_deliveries" USING btree ("status","next_attempt_at");