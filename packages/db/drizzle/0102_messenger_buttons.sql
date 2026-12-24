CREATE TABLE "messenger_buttons" (
	"id" text PRIMARY KEY NOT NULL,
	"id_hash" text NOT NULL,
	"link_id" text NOT NULL,
	"message_id" text NOT NULL,
	"proposal_id" text NOT NULL,
	"action" text NOT NULL,
	"fingerprint" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_proposals" ADD COLUMN "decided_in" text;--> statement-breakpoint
ALTER TABLE "messenger_messages" ADD COLUMN "proposal_id" text;--> statement-breakpoint
ALTER TABLE "messenger_messages" ADD COLUMN "view" text;--> statement-breakpoint
ALTER TABLE "messenger_buttons" ADD CONSTRAINT "messenger_buttons_link_id_messenger_links_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."messenger_links"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messenger_buttons" ADD CONSTRAINT "messenger_buttons_message_id_messenger_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messenger_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messenger_buttons" ADD CONSTRAINT "messenger_buttons_proposal_id_agent_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."agent_proposals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "messenger_buttons_hash_idx" ON "messenger_buttons" USING btree ("id_hash");--> statement-breakpoint
CREATE INDEX "messenger_buttons_message_idx" ON "messenger_buttons" USING btree ("message_id");--> statement-breakpoint
ALTER TABLE "messenger_messages" ADD CONSTRAINT "messenger_messages_proposal_id_agent_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."agent_proposals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "messenger_messages_approval_idx" ON "messenger_messages" USING btree ("next_attempt_at") WHERE kind = 'approval' and status = 'sent';