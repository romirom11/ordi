CREATE TABLE "agent_dry_run_calls" (
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"seq" integer NOT NULL,
	"tool" text NOT NULL,
	"connector" text,
	"arguments" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"approval" text DEFAULT 'never' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "api_tokens" ADD COLUMN "dry_run" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "dry_run" jsonb;--> statement-breakpoint
ALTER TABLE "agent_dry_run_calls" ADD CONSTRAINT "agent_dry_run_calls_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_dry_run_calls_run_seq_idx" ON "agent_dry_run_calls" USING btree ("run_id","seq");--> statement-breakpoint
CREATE INDEX "agent_runs_dry_run_idx" ON "agent_runs" USING btree ("requested_by","created_at") WHERE dry_run is not null;