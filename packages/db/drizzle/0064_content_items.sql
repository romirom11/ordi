CREATE TABLE "content_item_approvals" (
	"id" text PRIMARY KEY NOT NULL,
	"item_id" text NOT NULL,
	"approver_id" text NOT NULL,
	"snapshot" jsonb NOT NULL,
	"snapshot_hash" text NOT NULL,
	"item_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "content_item_comments" (
	"id" text PRIMARY KEY NOT NULL,
	"item_id" text NOT NULL,
	"author_id" text NOT NULL,
	"via" text,
	"body" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"kind" text DEFAULT 'comment' NOT NULL,
	"reactions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"edited_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "content_item_parts" (
	"id" text PRIMARY KEY NOT NULL,
	"item_id" text NOT NULL,
	"position" integer NOT NULL,
	"body" text DEFAULT '' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "content_item_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"item_id" text NOT NULL,
	"parts" jsonb NOT NULL,
	"author_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "content_items" (
	"id" text PRIMARY KEY NOT NULL,
	"brand_id" text NOT NULL,
	"account_id" text NOT NULL,
	"type" text DEFAULT 'post' NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"paused_from" text,
	"publish_at" timestamp with time zone,
	"timezone" text DEFAULT 'Europe/Kyiv' NOT NULL,
	"topic" text DEFAULT '' NOT NULL,
	"media_note" text,
	"blocker" text,
	"sources" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"target_url" text,
	"published_url" text,
	"published_at" timestamp with time zone,
	"assignee_id" text,
	"rubric_id" text,
	"idea_id" text,
	"sibling_of" text,
	"external_key" text,
	"returned" boolean DEFAULT false NOT NULL,
	"first_submitted_at" timestamp with time zone,
	"custom_fields" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "content_item_approvals" ADD CONSTRAINT "content_item_approvals_item_id_content_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."content_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_item_approvals" ADD CONSTRAINT "content_item_approvals_approver_id_users_id_fk" FOREIGN KEY ("approver_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_item_comments" ADD CONSTRAINT "content_item_comments_item_id_content_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."content_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_item_comments" ADD CONSTRAINT "content_item_comments_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_item_parts" ADD CONSTRAINT "content_item_parts_item_id_content_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."content_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_item_versions" ADD CONSTRAINT "content_item_versions_item_id_content_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."content_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_item_versions" ADD CONSTRAINT "content_item_versions_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_items" ADD CONSTRAINT "content_items_brand_id_content_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."content_brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_items" ADD CONSTRAINT "content_items_account_id_content_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."content_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_items" ADD CONSTRAINT "content_items_assignee_id_users_id_fk" FOREIGN KEY ("assignee_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_items" ADD CONSTRAINT "content_items_rubric_id_content_rubrics_id_fk" FOREIGN KEY ("rubric_id") REFERENCES "public"."content_rubrics"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_items" ADD CONSTRAINT "content_items_sibling_of_content_items_id_fk" FOREIGN KEY ("sibling_of") REFERENCES "public"."content_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "content_item_approvals_item_idx" ON "content_item_approvals" USING btree ("item_id","created_at");--> statement-breakpoint
CREATE INDEX "content_item_comments_item_idx" ON "content_item_comments" USING btree ("item_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "content_item_parts_item_position_idx" ON "content_item_parts" USING btree ("item_id","position");--> statement-breakpoint
CREATE INDEX "content_item_versions_item_idx" ON "content_item_versions" USING btree ("item_id","created_at");--> statement-breakpoint
CREATE INDEX "content_items_brand_publish_idx" ON "content_items" USING btree ("brand_id","publish_at");--> statement-breakpoint
CREATE INDEX "content_items_status_idx" ON "content_items" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "content_items_brand_external_key_live_idx" ON "content_items" USING btree ("brand_id","external_key") WHERE deleted_at is null and external_key is not null;