CREATE TABLE "decision_codes" (
	"id" text PRIMARY KEY NOT NULL,
	"quote_id" text NOT NULL,
	"quote_version" integer NOT NULL,
	"email" text NOT NULL,
	"code_hash" text NOT NULL,
	"requester_key" text NOT NULL,
	"tries" integer DEFAULT 0 NOT NULL,
	"state" text DEFAULT 'sending' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN "accepted_version" integer;--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN "accepted_email" text;--> statement-breakpoint
ALTER TABLE "decision_codes" ADD CONSTRAINT "decision_codes_quote_id_quotes_id_fk" FOREIGN KEY ("quote_id") REFERENCES "public"."quotes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "decision_codes_quote_idx" ON "decision_codes" USING btree ("quote_id");--> statement-breakpoint
CREATE INDEX "decision_codes_created_idx" ON "decision_codes" USING btree ("created_at");