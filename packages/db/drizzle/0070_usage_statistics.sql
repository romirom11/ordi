ALTER TABLE "sessions" ADD COLUMN "client" text;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "instance_id" text DEFAULT gen_random_uuid()::text NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_settings" ADD COLUMN "telemetry_enabled" boolean DEFAULT true NOT NULL;