CREATE TABLE "content_accounts" (
	"id" text PRIMARY KEY NOT NULL,
	"brand_id" text NOT NULL,
	"network_id" text NOT NULL,
	"handle" text NOT NULL,
	"url" text,
	"kind" text DEFAULT 'page' NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"archived_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "content_brands" (
	"id" text PRIMARY KEY NOT NULL,
	"project_id" text NOT NULL,
	"name" text NOT NULL,
	"color" text DEFAULT '#6b7280' NOT NULL,
	"language" text DEFAULT 'uk' NOT NULL,
	"positioning" text DEFAULT '' NOT NULL,
	"audience" text DEFAULT '' NOT NULL,
	"tone" text DEFAULT '' NOT NULL,
	"banned_topics" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"banned_words" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"banned_symbols" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"never_mention" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"number_rules" text DEFAULT '' NOT NULL,
	"facts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "content_networks" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"char_limit" integer,
	"size_presets" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "content_rubrics" (
	"id" text PRIMARY KEY NOT NULL,
	"brand_id" text NOT NULL,
	"name" text NOT NULL,
	"target_share" integer,
	"color" text DEFAULT '#6b7280' NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"archived_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "content_accounts" ADD CONSTRAINT "content_accounts_brand_id_content_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."content_brands"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_accounts" ADD CONSTRAINT "content_accounts_network_id_content_networks_id_fk" FOREIGN KEY ("network_id") REFERENCES "public"."content_networks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_brands" ADD CONSTRAINT "content_brands_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_rubrics" ADD CONSTRAINT "content_rubrics_brand_id_content_brands_id_fk" FOREIGN KEY ("brand_id") REFERENCES "public"."content_brands"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "content_accounts_brand_idx" ON "content_accounts" USING btree ("brand_id");--> statement-breakpoint
CREATE INDEX "content_brands_project_idx" ON "content_brands" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "content_brands_project_name_live_idx" ON "content_brands" USING btree ("project_id",lower("name")) WHERE deleted_at is null;--> statement-breakpoint
CREATE INDEX "content_rubrics_brand_idx" ON "content_rubrics" USING btree ("brand_id");--> statement-breakpoint
-- The networks most teams start with; each is data the workspace can edit or archive.
INSERT INTO "content_networks" ("id", "kind", "name", "char_limit", "size_presets", "position") VALUES
  ('cnet_x', 'x', 'X', 280, '[{"label":"Post","width":1600,"height":900},{"label":"Header","width":1500,"height":500}]'::jsonb, 0),
  ('cnet_linkedin', 'linkedin', 'LinkedIn', 3000, '[{"label":"Post (landscape)","width":1200,"height":627},{"label":"Post (square)","width":1080,"height":1080},{"label":"Page cover","width":4200,"height":700},{"label":"Profile cover","width":1584,"height":396}]'::jsonb, 1),
  ('cnet_instagram', 'instagram', 'Instagram', 2200, '[{"label":"Square","width":1080,"height":1080},{"label":"Portrait","width":1080,"height":1350},{"label":"Story","width":1080,"height":1920}]'::jsonb, 2),
  ('cnet_telegram', 'telegram', 'Telegram', 4096, '[]'::jsonb, 3)
ON CONFLICT ("id") DO NOTHING;
