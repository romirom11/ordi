ALTER TABLE "content_item_versions" ADD COLUMN "run_id" text;--> statement-breakpoint
ALTER TABLE "content_items" ADD COLUMN "upsert_fingerprint" text;