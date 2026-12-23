ALTER TABLE "time_entries" ADD COLUMN "rate_currency" text;--> statement-breakpoint
-- Entries made before the currency was kept take it from their project's rate:
-- the person's own or the project default, first the one whose amount still
-- matches. An entry whose rate is gone stays null and reads as the client's
-- currency. Only the new column is written: with the triggers off, versions
-- and updated_at stay as they are.
ALTER TABLE "time_entries" DISABLE TRIGGER USER;--> statement-breakpoint
UPDATE "time_entries" te SET "rate_currency" = (
  SELECT pr.currency FROM "project_rates" pr
  WHERE pr.project_id = te.project_id AND (pr.user_id = te.user_id OR pr.user_id IS NULL)
  ORDER BY (pr.hourly_rate = te.hourly_rate) DESC, pr.user_id NULLS LAST
  LIMIT 1
)
WHERE te.hourly_rate > 0;--> statement-breakpoint
ALTER TABLE "time_entries" ENABLE TRIGGER USER;
