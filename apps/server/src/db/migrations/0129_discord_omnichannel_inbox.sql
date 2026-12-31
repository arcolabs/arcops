ALTER TABLE "inbox_threads" ADD COLUMN IF NOT EXISTS "conversation_key" text;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD COLUMN IF NOT EXISTS "external_sender_id" text;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD COLUMN IF NOT EXISTS "external_sender_handle" text;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD COLUMN IF NOT EXISTS "channel_context_json" jsonb;--> statement-breakpoint
ALTER TABLE "inbox_threads" DROP CONSTRAINT IF EXISTS "inbox_threads_channel_ck";--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD CONSTRAINT "inbox_threads_channel_ck" CHECK ("inbox_threads"."channel" IN ('email', 'telegram', 'discord'));--> statement-breakpoint
ALTER TABLE "inbox_outbound_deliveries" DROP CONSTRAINT IF EXISTS "inbox_outbound_deliveries_provider_ck";--> statement-breakpoint
ALTER TABLE "inbox_outbound_deliveries" ADD CONSTRAINT "inbox_outbound_deliveries_provider_ck" CHECK ("inbox_outbound_deliveries"."provider" IN ('resend', 'cloudflare_email', 'telegram', 'discord'));--> statement-breakpoint
CREATE UNIQUE INDEX "inbox_threads_conversation_active_uq" ON "inbox_threads" USING btree ("site_id","channel","conversation_key") WHERE "inbox_threads"."conversation_key" IS NOT NULL AND "inbox_threads"."status" IN ('open', 'waiting', 'snoozed');--> statement-breakpoint
CREATE TABLE "discord_bots" (
	"id" serial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"bot_uid" text NOT NULL,
	"application_id" text,
	"bot_username" text,
	"guild_id" text NOT NULL,
	"encrypted_bot_token" text NOT NULL,
	"ciphertext_key_id" text,
	"ticket_category_ids_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"forum_channel_ids_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"public_channel_ids_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"guard_only_channel_ids_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"ticket_panel_channel_id" text,
	"staff_role_ids_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"trusted_role_ids_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"admin_discord_user_ids_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"forbidden_terms_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"auto_thread_on_reply" boolean DEFAULT true NOT NULL,
	"debounce_secs" integer DEFAULT 30 NOT NULL,
	"max_hold_secs" integer DEFAULT 90 NOT NULL,
	"gateway_session_id" text,
	"gateway_resume_url" text,
	"gateway_last_seq" integer,
	"status" text DEFAULT 'paused' NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "discord_bots_status_ck" CHECK ("discord_bots"."status" IN ('paused', 'active', 'error')),
	CONSTRAINT "discord_bots_debounce_ck" CHECK ("discord_bots"."debounce_secs" >= 0 AND "discord_bots"."max_hold_secs" >= "discord_bots"."debounce_secs")
);
--> statement-breakpoint
CREATE TABLE "discord_messages_seen" (
	"bot_id" integer NOT NULL,
	"message_id" text NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "discord_messages_seen_pk" PRIMARY KEY("bot_id","message_id")
);
--> statement-breakpoint
CREATE TABLE "discord_inbound_buffers" (
	"id" serial PRIMARY KEY NOT NULL,
	"bot_id" integer NOT NULL,
	"site_id" integer NOT NULL,
	"guild_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"parent_channel_id" text,
	"thread_id" text,
	"conversation_key" text NOT NULL,
	"visibility" text NOT NULL,
	"discord_user_id" text NOT NULL,
	"discord_username" text,
	"channel_name" text,
	"thread_title" text,
	"reply_to_message_id" text,
	"quoted_context_json" jsonb,
	"message_ids_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"combined_text" text DEFAULT '' NOT NULL,
	"attachments_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"state" text DEFAULT 'buffering' NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"debounce_until" timestamp with time zone NOT NULL,
	"max_hold_until" timestamp with time zone NOT NULL,
	"flushed_thread_id" integer,
	CONSTRAINT "discord_inbound_buffers_visibility_ck" CHECK ("discord_inbound_buffers"."visibility" IN ('private', 'public_group')),
	CONSTRAINT "discord_inbound_buffers_state_ck" CHECK ("discord_inbound_buffers"."state" IN ('buffering', 'flushing', 'done'))
);
--> statement-breakpoint
CREATE TABLE "discord_customer_links" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"discord_user_id" text NOT NULL,
	"discord_username" text,
	"product_user_id" integer,
	"email" text,
	"verified" boolean DEFAULT false NOT NULL,
	"verified_via" text,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "discord_bots" ADD CONSTRAINT "discord_bots_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discord_bots" ADD CONSTRAINT "discord_bots_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discord_bots" ADD CONSTRAINT "discord_bots_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discord_messages_seen" ADD CONSTRAINT "discord_messages_seen_bot_id_discord_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."discord_bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discord_inbound_buffers" ADD CONSTRAINT "discord_inbound_buffers_bot_id_discord_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."discord_bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discord_inbound_buffers" ADD CONSTRAINT "discord_inbound_buffers_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discord_customer_links" ADD CONSTRAINT "discord_customer_links_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "discord_bots_bot_uid_uq" ON "discord_bots" USING btree ("bot_uid");--> statement-breakpoint
CREATE INDEX "idx_discord_bots_site" ON "discord_bots" USING btree ("site_id");--> statement-breakpoint
CREATE INDEX "idx_discord_bots_org_site" ON "discord_bots" USING btree ("org_id","site_id");--> statement-breakpoint
CREATE INDEX "idx_discord_bots_status" ON "discord_bots" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "discord_inbound_buffers_active_uq" ON "discord_inbound_buffers" USING btree ("bot_id","conversation_key","discord_user_id") WHERE "discord_inbound_buffers"."state" = 'buffering';--> statement-breakpoint
CREATE INDEX "idx_discord_inbound_buffers_due" ON "discord_inbound_buffers" USING btree ("state","debounce_until","max_hold_until");--> statement-breakpoint
CREATE INDEX "idx_discord_inbound_buffers_site_user" ON "discord_inbound_buffers" USING btree ("site_id","channel_id","discord_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "discord_customer_links_site_user_uq" ON "discord_customer_links" USING btree ("site_id","discord_user_id");--> statement-breakpoint
CREATE INDEX "idx_discord_customer_links_site_product_user" ON "discord_customer_links" USING btree ("site_id","product_user_id");--> statement-breakpoint
CREATE INDEX "idx_discord_customer_links_site_email" ON "discord_customer_links" USING btree ("site_id","email");
