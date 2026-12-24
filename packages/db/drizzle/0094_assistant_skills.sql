CREATE TABLE "assistant_skill_consents" (
	"user_id" text NOT NULL,
	"skill_id" text NOT NULL,
	"skill_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "assistant_skill_consents_user_id_skill_id_pk" PRIMARY KEY("user_id","skill_id")
);
--> statement-breakpoint
CREATE TABLE "assistant_skills" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_id" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"instruction" text NOT NULL,
	"shared" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "assistant_skill_consents" ADD CONSTRAINT "assistant_skill_consents_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_skill_consents" ADD CONSTRAINT "assistant_skill_consents_skill_id_assistant_skills_id_fk" FOREIGN KEY ("skill_id") REFERENCES "public"."assistant_skills"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assistant_skills" ADD CONSTRAINT "assistant_skills_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "assistant_skills_owner_name_idx" ON "assistant_skills" USING btree ("owner_id",lower("name"));--> statement-breakpoint
CREATE INDEX "assistant_skills_shared_idx" ON "assistant_skills" USING btree ("name") WHERE shared;