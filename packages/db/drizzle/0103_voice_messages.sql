ALTER TABLE "messenger_links" ADD COLUMN "voice_told" text;--> statement-breakpoint
ALTER TABLE "messenger_updates" ADD COLUMN "hearing_until" timestamp with time zone;