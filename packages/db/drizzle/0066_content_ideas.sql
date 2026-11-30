CREATE TABLE "content_ideas" (
	"id" text PRIMARY KEY NOT NULL,
	"brand_id" text NOT NULL,
	"rubric_id" text,
	"topic" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"source_url" text,
	"priority" text DEFAULT 'medium' NOT NULL,
	"proposed_by" text,
	"status" text DEFAULT 'new' NOT NULL,
	"content_item_id" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "content_rubric_drift_pp" integer DEFAULT 10 NOT NULL;--> statement-breakpoint
ALTER TABLE "content_ideas" ADD CONSTRAINT "content_ideas_brand_id_content_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."content_brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_ideas" ADD CONSTRAINT "content_ideas_rubric_id_content_rubrics_id_fk" FOREIGN KEY ("rubric_id") REFERENCES "public"."content_rubrics"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_ideas" ADD CONSTRAINT "content_ideas_proposed_by_users_id_fk" FOREIGN KEY ("proposed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_ideas" ADD CONSTRAINT "content_ideas_content_item_id_content_items_id_fk" FOREIGN KEY ("content_item_id") REFERENCES "public"."content_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "content_ideas_brand_status_idx" ON "content_ideas" USING btree ("brand_id","status");--> statement-breakpoint
CREATE INDEX "content_ideas_content_item_idx" ON "content_ideas" USING btree ("content_item_id");--> statement-breakpoint
-- NOT VALID: idea_id existed before the idea bank, so rows written before it are
-- left unchecked (an install may hold values that name nothing); every new or
-- changed value must name an idea.
ALTER TABLE "content_items" ADD CONSTRAINT "content_items_idea_id_content_ideas_id_fk" FOREIGN KEY ("idea_id") REFERENCES "public"."content_ideas"("id") ON DELETE no action ON UPDATE no action NOT VALID;