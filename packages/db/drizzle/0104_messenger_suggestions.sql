ALTER TABLE "messenger_buttons" ALTER COLUMN "proposal_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "messenger_buttons" ADD COLUMN "suggestion_action" text;--> statement-breakpoint
ALTER TABLE "messenger_links" ADD COLUMN "suggestions" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "messenger_messages" ADD COLUMN "suggestion_id" text;--> statement-breakpoint
ALTER TABLE "messenger_messages" ADD CONSTRAINT "messenger_messages_suggestion_id_suggestions_id_fk" FOREIGN KEY ("suggestion_id") REFERENCES "public"."suggestions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "messenger_messages_suggestion_idx" ON "messenger_messages" USING btree ("suggestion_id") WHERE suggestion_id is not null;