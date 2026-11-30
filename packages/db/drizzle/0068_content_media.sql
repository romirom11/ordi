CREATE TABLE "content_asset_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"asset_id" text NOT NULL,
	"version_no" integer NOT NULL,
	"attachment_id" text NOT NULL,
	"comment" text,
	"rejected_reason" text,
	"rejected_by" text,
	"rejected_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "content_assets" (
	"id" text PRIMARY KEY NOT NULL,
	"brand_id" text NOT NULL,
	"title" text NOT NULL,
	"type" text DEFAULT 'other' NOT NULL,
	"networks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"size_preset" text,
	"width" integer,
	"height" integer,
	"tags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"used_at" text,
	"description" text DEFAULT '' NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "content_item_assets" (
	"item_id" text NOT NULL,
	"asset_version_id" text NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "content_item_assets_item_id_asset_version_id_pk" PRIMARY KEY("item_id","asset_version_id")
);
--> statement-breakpoint
ALTER TABLE "content_asset_versions" ADD CONSTRAINT "content_asset_versions_asset_id_content_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."content_assets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_asset_versions" ADD CONSTRAINT "content_asset_versions_attachment_id_attachments_id_fk" FOREIGN KEY ("attachment_id") REFERENCES "public"."attachments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_asset_versions" ADD CONSTRAINT "content_asset_versions_rejected_by_users_id_fk" FOREIGN KEY ("rejected_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_assets" ADD CONSTRAINT "content_assets_brand_id_content_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."content_brands"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_item_assets" ADD CONSTRAINT "content_item_assets_item_id_content_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."content_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_item_assets" ADD CONSTRAINT "content_item_assets_asset_version_id_content_asset_versions_id_fk" FOREIGN KEY ("asset_version_id") REFERENCES "public"."content_asset_versions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "content_asset_versions_asset_no_idx" ON "content_asset_versions" USING btree ("asset_id","version_no");--> statement-breakpoint
CREATE UNIQUE INDEX "content_asset_versions_attachment_idx" ON "content_asset_versions" USING btree ("attachment_id");--> statement-breakpoint
CREATE INDEX "content_assets_brand_idx" ON "content_assets" USING btree ("brand_id","updated_at");--> statement-breakpoint
CREATE INDEX "content_item_assets_version_idx" ON "content_item_assets" USING btree ("asset_version_id");