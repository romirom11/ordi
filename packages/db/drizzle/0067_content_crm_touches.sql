ALTER TABLE "sales_activities" ADD COLUMN "content_item_id" text;--> statement-breakpoint
CREATE INDEX "sales_activities_content_item_idx" ON "sales_activities" USING btree ("content_item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "sales_activities_content_item_live_idx" ON "sales_activities" USING btree ("content_item_id") WHERE content_item_id is not null and status <> 'cancelled' and deleted_at is null;--> statement-breakpoint
-- The publication a touch belongs to. No drizzle-level reference: the content
-- schema imports projects, which imports the CRM schema. A publication is
-- soft-deleted, so the FK only guards against a dangling id.
ALTER TABLE "sales_activities" ADD CONSTRAINT "sales_activities_content_item_id_content_items_id_fk" FOREIGN KEY ("content_item_id") REFERENCES "public"."content_items"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- Two CRM fields the Lead Scout fills (content plan KD10): data, not code.
-- A workspace that already has a field under either key keeps its own, in
-- any scope: a project's own field of that key is not shadowed by a
-- workspace-wide one (NOT EXISTS), and a workspace-wide one is caught by
-- the unique index too (ON CONFLICT).
INSERT INTO "custom_field_definitions" ("id", "entity_type", "key", "label", "type", "icon", "options", "position")
SELECT 'cfd_contacts_linkedin_profile', 'contacts', 'linkedin_profile', 'LinkedIn profile', 'url', 'link', '[]'::jsonb,
  coalesce((SELECT max("position") + 1 FROM "custom_field_definitions" WHERE "entity_type" = 'contacts' AND "project_id" IS NULL), 0)
WHERE NOT EXISTS (SELECT 1 FROM "custom_field_definitions" WHERE "entity_type" = 'contacts' AND "key" = 'linkedin_profile')
ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO "custom_field_definitions" ("id", "entity_type", "key", "label", "type", "icon", "options", "position", "show_in_list")
SELECT 'cfd_leads_priority', 'leads', 'priority', 'Priority', 'select', 'star',
  '[{"value":"A","label":"A"},{"value":"B","label":"B"},{"value":"C","label":"C"}]'::jsonb,
  coalesce((SELECT max("position") + 1 FROM "custom_field_definitions" WHERE "entity_type" = 'leads' AND "project_id" IS NULL), 0),
  true
WHERE NOT EXISTS (SELECT 1 FROM "custom_field_definitions" WHERE "entity_type" = 'leads' AND "key" = 'priority')
ON CONFLICT DO NOTHING;
