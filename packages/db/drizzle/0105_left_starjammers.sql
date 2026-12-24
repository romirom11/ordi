CREATE TABLE "change_order_tasks" (
	"task_id" text PRIMARY KEY NOT NULL,
	"quote_id" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN "kind" text DEFAULT 'quote' NOT NULL;--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN "hours" numeric(10, 2);--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN "show_hours" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN "deadline_days" integer;--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN "new_end_date" text;--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN "tasks" jsonb;--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN "request_id" text;--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN "applied_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN "moved_end" jsonb;--> statement-breakpoint
ALTER TABLE "change_order_tasks" ADD CONSTRAINT "change_order_tasks_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "change_order_tasks" ADD CONSTRAINT "change_order_tasks_quote_id_quotes_id_fk" FOREIGN KEY ("quote_id") REFERENCES "public"."quotes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "change_order_tasks_quote_idx" ON "change_order_tasks" USING btree ("quote_id");--> statement-breakpoint
CREATE INDEX "quotes_change_order_idx" ON "quotes" USING btree ("project_id") WHERE kind = 'change_order';--> statement-breakpoint
CREATE INDEX "quotes_request_idx" ON "quotes" USING btree ("request_id") WHERE request_id is not null;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_kind_check" CHECK ("quotes"."kind" in ('quote', 'change_order'));--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_change_order_check" CHECK ("quotes"."kind" = 'quote' or "quotes"."project_id" is not null);