CREATE TABLE "content_review_link_items" (
	"link_id" text NOT NULL,
	"item_id" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "content_review_link_items_link_id_item_id_pk" PRIMARY KEY("link_id","item_id")
);
--> statement-breakpoint
CREATE TABLE "content_review_links" (
	"id" text PRIMARY KEY NOT NULL,
	"brand_id" text NOT NULL,
	"token_hash" text NOT NULL,
	"token" text NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	"last_opened_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "content_review_links_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
ALTER TABLE "content_item_approvals" ALTER COLUMN "approver_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "content_item_comments" ALTER COLUMN "author_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "content_item_approvals" ADD COLUMN "review_link_id" text;--> statement-breakpoint
ALTER TABLE "content_item_approvals" ADD COLUMN "client_name" text;--> statement-breakpoint
ALTER TABLE "content_item_comments" ADD COLUMN "review_link_id" text;--> statement-breakpoint
ALTER TABLE "content_item_comments" ADD COLUMN "client_name" text;--> statement-breakpoint
ALTER TABLE "content_review_link_items" ADD CONSTRAINT "content_review_link_items_link_id_content_review_links_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."content_review_links"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_review_link_items" ADD CONSTRAINT "content_review_link_items_item_id_content_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."content_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_review_links" ADD CONSTRAINT "content_review_links_brand_id_content_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."content_brands"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "content_review_link_items_item_idx" ON "content_review_link_items" USING btree ("item_id");--> statement-breakpoint
CREATE INDEX "content_review_links_brand_idx" ON "content_review_links" USING btree ("brand_id","created_at");--> statement-breakpoint
ALTER TABLE "content_item_approvals" ADD CONSTRAINT "content_item_approvals_review_link_id_content_review_links_id_fk" FOREIGN KEY ("review_link_id") REFERENCES "public"."content_review_links"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_item_comments" ADD CONSTRAINT "content_item_comments_review_link_id_content_review_links_id_fk" FOREIGN KEY ("review_link_id") REFERENCES "public"."content_review_links"("id") ON DELETE set null ON UPDATE no action;