ALTER TABLE "email_deliveries" ADD COLUMN "invoice_id" text;--> statement-breakpoint
ALTER TABLE "email_deliveries" ADD COLUMN "stated" jsonb;--> statement-breakpoint
CREATE INDEX "email_deliveries_invoice_idx" ON "email_deliveries" USING btree ("invoice_id");--> statement-breakpoint
-- Reminders from before this column, whichever key their version gave them: invoice-reminder:{invoice}:{rule} or with :{log} after it.
UPDATE "email_deliveries" SET "invoice_id" = split_part("idempotency_key", ':', 2) WHERE "invoice_id" IS NULL AND "idempotency_key" LIKE 'invoice-reminder:%';
