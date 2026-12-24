CREATE TABLE "project_budgets" (
	"project_id" text PRIMARY KEY NOT NULL,
	"period" text DEFAULT 'total' NOT NULL,
	"amount" numeric(14, 2),
	"currency" text,
	"hours" numeric(10, 2),
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "project_budgets_period_check" CHECK ("project_budgets"."period" in ('total', 'month')),
	CONSTRAINT "project_budgets_some_check" CHECK ("project_budgets"."amount" is not null or "project_budgets"."hours" is not null),
	CONSTRAINT "project_budgets_currency_check" CHECK (("project_budgets"."amount" is null) = ("project_budgets"."currency" is null)),
	CONSTRAINT "project_budgets_positive_check" CHECK (coalesce("project_budgets"."amount", 1) > 0 and coalesce("project_budgets"."hours", 1) > 0)
);
--> statement-breakpoint
ALTER TABLE "quotes" ADD COLUMN "deal_id" text;--> statement-breakpoint
ALTER TABLE "project_budgets" ADD CONSTRAINT "project_budgets_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_deal_id_deals_id_fk" FOREIGN KEY ("deal_id") REFERENCES "public"."deals"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "quotes_deal_idx" ON "quotes" USING btree ("deal_id");