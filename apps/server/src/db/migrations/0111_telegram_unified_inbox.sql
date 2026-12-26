CREATE TABLE "telegram_bots" (
	"id" serial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"bot_uid" text NOT NULL,
	"bot_username" text,
	"encrypted_bot_token" text NOT NULL,
	"ciphertext_key_id" text,
	"webhook_secret" text NOT NULL,
	"ingest_mode" text DEFAULT 'webhook' NOT NULL,
	"allowed_chat_ids_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"admin_tg_user_ids_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"forbidden_terms_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"debounce_secs" integer DEFAULT 45 NOT NULL,
	"max_hold_secs" integer DEFAULT 120 NOT NULL,
	"can_read_all_group_messages" boolean DEFAULT false NOT NULL,
	"last_update_id" bigint DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'paused' NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "telegram_bots_ingest_mode_ck" CHECK ("telegram_bots"."ingest_mode" IN ('webhook', 'polling')),
	CONSTRAINT "telegram_bots_status_ck" CHECK ("telegram_bots"."status" IN ('paused', 'active', 'error')),
	CONSTRAINT "telegram_bots_debounce_ck" CHECK ("telegram_bots"."debounce_secs" >= 0 AND "telegram_bots"."max_hold_secs" >= "telegram_bots"."debounce_secs")
);
--> statement-breakpoint
CREATE TABLE "telegram_inbound_buffers" (
	"id" serial PRIMARY KEY NOT NULL,
	"bot_id" integer NOT NULL,
	"site_id" integer NOT NULL,
	"chat_id" bigint NOT NULL,
	"topic_id" bigint,
	"tg_user_id" bigint NOT NULL,
	"tg_username" text,
	"visibility" text NOT NULL,
	"individual_sender" boolean DEFAULT true NOT NULL,
	"reply_to_message_id" bigint,
	"quoted_context_json" jsonb,
	"message_ids_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"combined_text" text DEFAULT '' NOT NULL,
	"attachments_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"state" text DEFAULT 'buffering' NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"debounce_until" timestamp with time zone NOT NULL,
	"max_hold_until" timestamp with time zone NOT NULL,
	"flushed_thread_id" integer,
	CONSTRAINT "telegram_inbound_buffers_visibility_ck" CHECK ("telegram_inbound_buffers"."visibility" IN ('private', 'public_group')),
	CONSTRAINT "telegram_inbound_buffers_state_ck" CHECK ("telegram_inbound_buffers"."state" IN ('buffering', 'flushing', 'done'))
);
--> statement-breakpoint
CREATE TABLE "telegram_updates_seen" (
	"bot_id" integer NOT NULL,
	"update_id" bigint NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "telegram_updates_seen_pk" PRIMARY KEY("bot_id","update_id")
);
--> statement-breakpoint
ALTER TABLE "inbox_outbound_deliveries" DROP CONSTRAINT "inbox_outbound_deliveries_provider_ck";--> statement-breakpoint
ALTER TABLE "inbox_messages" ALTER COLUMN "from_email" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "inbox_messages" ALTER COLUMN "to_emails_json" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "inbox_messages" ADD COLUMN "sender_handle" text;--> statement-breakpoint
ALTER TABLE "inbox_messages" ADD COLUMN "channel_meta_json" jsonb;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD COLUMN "channel" text DEFAULT 'email' NOT NULL;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD COLUMN "visibility" text DEFAULT 'private' NOT NULL;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD COLUMN "tg_bot_id" integer;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD COLUMN "tg_chat_id" bigint;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD COLUMN "tg_topic_id" bigint;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD COLUMN "tg_user_id" bigint;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD COLUMN "tg_username" text;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD COLUMN "last_inbound_tg_message_id" bigint;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD COLUMN "human_takeover_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD COLUMN "linked_product_user_id" integer;--> statement-breakpoint
ALTER TABLE "inbox_drafts" ADD COLUMN "approval_status" text DEFAULT 'draft' NOT NULL;--> statement-breakpoint
ALTER TABLE "inbox_drafts" ADD COLUMN "source" text DEFAULT 'human' NOT NULL;--> statement-breakpoint
ALTER TABLE "inbox_drafts" ADD COLUMN "approved_by_email" text;--> statement-breakpoint
ALTER TABLE "inbox_drafts" ADD COLUMN "approved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbox_drafts" ADD COLUMN "safety_flags_json" jsonb;--> statement-breakpoint
ALTER TABLE "telegram_bots" ADD CONSTRAINT "telegram_bots_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_bots" ADD CONSTRAINT "telegram_bots_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_bots" ADD CONSTRAINT "telegram_bots_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_inbound_buffers" ADD CONSTRAINT "telegram_inbound_buffers_bot_id_telegram_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."telegram_bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_inbound_buffers" ADD CONSTRAINT "telegram_inbound_buffers_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_updates_seen" ADD CONSTRAINT "telegram_updates_seen_bot_id_telegram_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."telegram_bots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "telegram_bots_bot_uid_uq" ON "telegram_bots" USING btree ("bot_uid");--> statement-breakpoint
CREATE INDEX "idx_telegram_bots_site" ON "telegram_bots" USING btree ("site_id");--> statement-breakpoint
CREATE INDEX "idx_telegram_bots_org_site" ON "telegram_bots" USING btree ("org_id","site_id");--> statement-breakpoint
CREATE INDEX "idx_telegram_bots_polling" ON "telegram_bots" USING btree ("ingest_mode","status");--> statement-breakpoint
CREATE UNIQUE INDEX "telegram_inbound_buffers_active_uq" ON "telegram_inbound_buffers" USING btree ("bot_id","chat_id",COALESCE("topic_id", 0),"tg_user_id") WHERE "telegram_inbound_buffers"."state" = 'buffering' AND "telegram_inbound_buffers"."individual_sender" = true;--> statement-breakpoint
CREATE INDEX "idx_telegram_inbound_buffers_due" ON "telegram_inbound_buffers" USING btree ("state","debounce_until","max_hold_until");--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD CONSTRAINT "inbox_threads_tg_bot_id_telegram_bots_id_fk" FOREIGN KEY ("tg_bot_id") REFERENCES "public"."telegram_bots"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_inbox_threads_site_channel_status" ON "inbox_threads" USING btree ("site_id","channel","status","last_message_at");--> statement-breakpoint
CREATE UNIQUE INDEX "inbox_threads_tg_active_user_uq" ON "inbox_threads" USING btree ("site_id","tg_bot_id","tg_chat_id",COALESCE("tg_topic_id", 0),"tg_user_id") WHERE "inbox_threads"."channel" = 'telegram' AND "inbox_threads"."status" IN ('open', 'snoozed') AND "inbox_threads"."tg_user_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "inbox_outbound_deliveries" ADD CONSTRAINT "inbox_outbound_deliveries_provider_ck" CHECK ("inbox_outbound_deliveries"."provider" IN ('resend', 'cloudflare_email', 'telegram'));--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD CONSTRAINT "inbox_threads_channel_ck" CHECK ("inbox_threads"."channel" IN ('email', 'telegram'));--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD CONSTRAINT "inbox_threads_visibility_ck" CHECK ("inbox_threads"."visibility" IN ('private', 'public_group'));--> statement-breakpoint
ALTER TABLE "inbox_drafts" ADD CONSTRAINT "inbox_drafts_approval_status_ck" CHECK ("inbox_drafts"."approval_status" IN ('draft', 'pending_approval', 'approved', 'rejected', 'sent'));--> statement-breakpoint
ALTER TABLE "inbox_drafts" ADD CONSTRAINT "inbox_drafts_source_ck" CHECK ("inbox_drafts"."source" IN ('human', 'agent_daemon', 'cli'));