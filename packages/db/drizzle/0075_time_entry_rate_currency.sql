ALTER TABLE "time_entries" ADD COLUMN "rate_currency" text;--> statement-breakpoint
-- Entries made before the currency was kept take it from the project rate they
-- were made at: the person's own or the project default with the same amount.
-- An entry whose rate has changed since stays null and reads as the client's
-- currency, as before: today's rate says nothing about the old one. Only the
-- new column is written: with the triggers off, versions and updated_at stay
-- as they are.
ALTER TABLE "time_entries" DISABLE TRIGGER USER;--> statement-breakpoint
UPDATE "time_entries" te SET "rate_currency" = (
  SELECT pr.currency FROM "project_rates" pr
  WHERE pr.project_id = te.project_id AND (pr.user_id = te.user_id OR pr.user_id IS NULL) AND pr.hourly_rate = te.hourly_rate
  ORDER BY pr.user_id NULLS LAST
  LIMIT 1
)
WHERE te.hourly_rate > 0;--> statement-breakpoint
ALTER TABLE "time_entries" ENABLE TRIGGER USER;
