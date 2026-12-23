ALTER TABLE "time_entries" ADD COLUMN "cost_currency" text;--> statement-breakpoint
ALTER TABLE "time_entries" ADD COLUMN "overhead_rate" numeric(14, 2) DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "time_entries" ADD COLUMN "overhead_currency" text;--> statement-breakpoint
-- Entries made before the currency was kept were costed at the salary in
-- effect on their day: its currency is theirs, also when the employee card
-- was deleted since (a live card goes first). An entry with no such salary
-- left stays null and reads as the workspace's currency. Overhead in another
-- currency was added to these costs 1:1 and cannot be told apart any more;
-- the amounts stay as they are. Only the new column is written: with the
-- triggers off, versions and updated_at stay as they are.
ALTER TABLE "time_entries" DISABLE TRIGGER USER;--> statement-breakpoint
UPDATE "time_entries" te SET "cost_currency" = (
  SELECT co.currency FROM "compensation" co
  JOIN "employees" e ON e.id = co.employee_id
  WHERE e.user_id = te.user_id
    AND left(co.effective_from, 10) <= to_char(te.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')
    AND (co.effective_to IS NULL OR left(co.effective_to, 10) >= to_char(te.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD'))
  ORDER BY e.deleted_at DESC NULLS FIRST, co.effective_from DESC
  LIMIT 1
)
WHERE te.cost_rate > 0;--> statement-breakpoint
ALTER TABLE "time_entries" ENABLE TRIGGER USER;
