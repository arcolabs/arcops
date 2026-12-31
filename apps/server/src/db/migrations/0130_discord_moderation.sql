CREATE TABLE "discord_moderation_actions" (
	"id" serial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"bot_id" integer,
	"guild_id" text NOT NULL,
	"channel_id" text NOT NULL,
	"thread_id_external" text,
	"discord_user_id" text NOT NULL,
	"discord_username" text,
	"inbox_thread_id" integer,
	"kind" text NOT NULL,
	"action" text NOT NULL,
	"status" text DEFAULT 'applied' NOT NULL,
	"deleted_message_ids_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"notice_channel_id" text,
	"notice_message_id" text,
	"notice_delete_after" timestamp with time zone,
	"notice_deleted_at" timestamp with time zone,
	"decision_intent" text,
	"decision_confidence" double precision,
	"reason" text,
	"actor_email" text,
	"reverted_at" timestamp with time zone,
	"reverted_by_email" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "discord_moderation_actions_kind_ck" CHECK ("discord_moderation_actions"."kind" IN ('pii_redaction','competitor_spam','guard_only_thread','manual_action')),
	CONSTRAINT "discord_moderation_actions_action_ck" CHECK ("discord_moderation_actions"."action" IN ('delete_pii_notice','delete_and_timeout_24h','delete_thread_and_timeout_24h','flagged_review','dry_run_would_timeout','manual_unmute','manual_ban','manual_delete_timeout','manual_delete_thread','manual_trust')),
	CONSTRAINT "discord_moderation_actions_status_ck" CHECK ("discord_moderation_actions"."status" IN ('applied','failed','reverted'))
);
--> statement-breakpoint
CREATE TABLE "discord_moderation_overrides" (
	"id" serial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"discord_user_id" text NOT NULL,
	"discord_username" text,
	"override" text NOT NULL,
	"reason" text,
	"created_by_email" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "discord_moderation_overrides_override_ck" CHECK ("discord_moderation_overrides"."override" IN ('trusted','blocked'))
);
--> statement-breakpoint
ALTER TABLE "discord_moderation_actions" ADD CONSTRAINT "discord_moderation_actions_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discord_moderation_actions" ADD CONSTRAINT "discord_moderation_actions_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discord_moderation_actions" ADD CONSTRAINT "discord_moderation_actions_bot_id_discord_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."discord_bots"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discord_moderation_actions" ADD CONSTRAINT "discord_moderation_actions_inbox_thread_id_inbox_threads_id_fk" FOREIGN KEY ("inbox_thread_id") REFERENCES "public"."inbox_threads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discord_moderation_actions" ADD CONSTRAINT "discord_moderation_actions_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discord_moderation_overrides" ADD CONSTRAINT "discord_moderation_overrides_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discord_moderation_overrides" ADD CONSTRAINT "discord_moderation_overrides_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "discord_moderation_overrides" ADD CONSTRAINT "discord_moderation_overrides_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_dc_mod_actions_site_created" ON "discord_moderation_actions" USING btree ("site_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_dc_mod_actions_site_user" ON "discord_moderation_actions" USING btree ("site_id","discord_user_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_dc_mod_actions_inbox_thread" ON "discord_moderation_actions" USING btree ("inbox_thread_id","created_at") WHERE "discord_moderation_actions"."inbox_thread_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_dc_mod_actions_notice_due" ON "discord_moderation_actions" USING btree ("notice_delete_after") WHERE "discord_moderation_actions"."notice_channel_id" IS NOT NULL AND "discord_moderation_actions"."notice_message_id" IS NOT NULL AND "discord_moderation_actions"."notice_delete_after" IS NOT NULL AND "discord_moderation_actions"."notice_deleted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "discord_moderation_overrides_site_user_uq" ON "discord_moderation_overrides" USING btree ("site_id","discord_user_id");--> statement-breakpoint
CREATE INDEX "idx_dc_mod_overrides_org_site" ON "discord_moderation_overrides" USING btree ("org_id","site_id");
