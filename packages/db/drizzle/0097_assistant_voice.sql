CREATE TABLE "assistant_voice_settings" (
	"id" text PRIMARY KEY DEFAULT 'workspace' NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"provider" text DEFAULT 'openai' NOT NULL,
	"base_url" text,
	"model" text NOT NULL,
	"secret" text,
	"checked_at" timestamp with time zone,
	"updated_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
