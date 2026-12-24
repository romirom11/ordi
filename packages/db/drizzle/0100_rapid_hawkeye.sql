CREATE TABLE "client_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"source" text NOT NULL,
	"source_id" text NOT NULL,
	"task_id" text,
	"title" text DEFAULT '' NOT NULL,
	"text" text DEFAULT '' NOT NULL,
	"requester" text,
	"verdict" text,
	"verdict_by" text,
	"decided_by" text,
	"line_id" text,
	"line_kind" text,
	"line_text" text,
	"reason" text,
	"problem" text,
	"checked_at" timestamp with time zone,
	"is_revision" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"turn_id" text,
	"turn_lines" jsonb,
	"auto_turns" integer DEFAULT 0 NOT NULL,
	"auto_turn_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "client_requests_status_check" CHECK ("client_requests"."status" in ('open', 'accepted', 'change_order', 'declined'))
);
--> statement-breakpoint
CREATE TABLE "scope_lines" (
	"id" text PRIMARY KEY NOT NULL,
	"scope_id" text NOT NULL,
	"kind" text NOT NULL,
	"text" text NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "scope_lines_kind_check" CHECK ("scope_lines"."kind" in ('included', 'excluded'))
);
--> statement-breakpoint
CREATE TABLE "scopes" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text,
	"quote_id" text,
	"revisions" integer,
	"auto_check" boolean DEFAULT true NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "scopes_owner_check" CHECK (("scopes"."project_id" is null) <> ("scopes"."quote_id" is null))
);
--> statement-breakpoint
ALTER TABLE "client_requests" ADD CONSTRAINT "client_requests_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_requests" ADD CONSTRAINT "client_requests_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "client_requests" ADD CONSTRAINT "client_requests_line_id_scope_lines_id_fk" FOREIGN KEY ("line_id") REFERENCES "public"."scope_lines"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scope_lines" ADD CONSTRAINT "scope_lines_scope_id_scopes_id_fk" FOREIGN KEY ("scope_id") REFERENCES "public"."scopes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scopes" ADD CONSTRAINT "scopes_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scopes" ADD CONSTRAINT "scopes_quote_id_quotes_id_fk" FOREIGN KEY ("quote_id") REFERENCES "public"."quotes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "client_requests_source_idx" ON "client_requests" USING btree ("source","source_id");--> statement-breakpoint
CREATE INDEX "client_requests_project_idx" ON "client_requests" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "client_requests_task_idx" ON "client_requests" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "client_requests_turn_idx" ON "client_requests" USING btree ("turn_id") WHERE turn_id is not null;--> statement-breakpoint
CREATE INDEX "scope_lines_scope_idx" ON "scope_lines" USING btree ("scope_id","position");--> statement-breakpoint
CREATE UNIQUE INDEX "scopes_project_idx" ON "scopes" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "scopes_quote_idx" ON "scopes" USING btree ("quote_id");