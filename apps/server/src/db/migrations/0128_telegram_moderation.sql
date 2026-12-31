CREATE TABLE "telegram_moderation_actions" (
	"id" serial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"bot_id" integer,
	"chat_id" bigint NOT NULL,
	"tg_user_id" bigint NOT NULL,
	"tg_username" text,
	"thread_id" integer,
	"kind" text NOT NULL,
	"action" text NOT NULL,
	"status" text DEFAULT 'applied' NOT NULL,
	"deleted_message_ids_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"notice_message_id" bigint,
	"notice_delete_after" timestamp with time zone,
	"notice_deleted_at" timestamp with time zone,
	"decision_intent" text,
	"decision_confidence" double precision,
	"reason" text,
	"actor_email" text,
	"reverted_at" timestamp with time zone,
	"reverted_by_email" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "telegram_moderation_actions_kind_ck" CHECK ("telegram_moderation_actions"."kind" IN ('pii_redaction','competitor_spam','manual_action')),
	CONSTRAINT "telegram_moderation_actions_action_ck" CHECK ("telegram_moderation_actions"."action" IN ('delete_pii_notice','delete_and_restrict_24h','flagged_review','dry_run_would_restrict','manual_unmute','manual_ban','manual_delete_mute','manual_trust')),
	CONSTRAINT "telegram_moderation_actions_status_ck" CHECK ("telegram_moderation_actions"."status" IN ('applied','failed','reverted'))
);
--> statement-breakpoint
CREATE TABLE "telegram_moderation_overrides" (
	"id" serial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"tg_user_id" bigint NOT NULL,
	"tg_username" text,
	"override" text NOT NULL,
	"reason" text,
	"created_by_email" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "telegram_moderation_overrides_override_ck" CHECK ("telegram_moderation_overrides"."override" IN ('trusted','blocked'))
);
--> statement-breakpoint
ALTER TABLE "telegram_moderation_actions" ADD CONSTRAINT "telegram_moderation_actions_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_moderation_actions" ADD CONSTRAINT "telegram_moderation_actions_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_moderation_actions" ADD CONSTRAINT "telegram_moderation_actions_bot_id_telegram_bots_id_fk" FOREIGN KEY ("bot_id") REFERENCES "public"."telegram_bots"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_moderation_actions" ADD CONSTRAINT "telegram_moderation_actions_thread_id_inbox_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."inbox_threads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_moderation_actions" ADD CONSTRAINT "telegram_moderation_actions_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_moderation_overrides" ADD CONSTRAINT "telegram_moderation_overrides_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_moderation_overrides" ADD CONSTRAINT "telegram_moderation_overrides_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_moderation_overrides" ADD CONSTRAINT "telegram_moderation_overrides_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_tg_mod_actions_site_created" ON "telegram_moderation_actions" USING btree ("site_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_tg_mod_actions_site_user" ON "telegram_moderation_actions" USING btree ("site_id","tg_user_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_tg_mod_actions_thread" ON "telegram_moderation_actions" USING btree ("thread_id","created_at") WHERE "telegram_moderation_actions"."thread_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_tg_mod_actions_notice_due" ON "telegram_moderation_actions" USING btree ("notice_delete_after") WHERE "telegram_moderation_actions"."notice_message_id" IS NOT NULL AND "telegram_moderation_actions"."notice_delete_after" IS NOT NULL AND "telegram_moderation_actions"."notice_deleted_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "telegram_moderation_overrides_site_user_uq" ON "telegram_moderation_overrides" USING btree ("site_id","tg_user_id");--> statement-breakpoint
CREATE INDEX "idx_tg_mod_overrides_org_site" ON "telegram_moderation_overrides" USING btree ("org_id","site_id");
