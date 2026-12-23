ALTER TABLE "payments" ADD COLUMN "received_amount" numeric(14, 2);--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "received_currency" text;