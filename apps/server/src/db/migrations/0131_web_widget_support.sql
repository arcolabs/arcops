-- M3: Embeddable website support widget
-- Adds web_widget channel + HMAC-verified external_user_id on inbox_threads,
-- and creates per-site configuration table site_web_widgets.

ALTER TABLE "inbox_threads" DROP CONSTRAINT IF EXISTS "inbox_threads_channel_ck";--> statement-breakpoint
ALTER TABLE "inbox_threads"
  ADD CONSTRAINT "inbox_threads_channel_ck"
  CHECK ("channel" IN ('email', 'telegram', 'discord', 'web_widget'));--> statement-breakpoint

ALTER TABLE "inbox_threads"
  ADD COLUMN IF NOT EXISTS "external_user_id" text;--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "idx_inbox_threads_widget_user"
  ON "inbox_threads" ("site_id", "external_user_id", "last_message_at" DESC, "id" DESC)
  WHERE "channel" = 'web_widget' AND "external_user_id" IS NOT NULL;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "site_web_widgets" (
  "id" serial PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "organization"("id") ON DELETE cascade,
  "site_id" integer NOT NULL REFERENCES "sites"("id") ON DELETE cascade,
  "public_key" text NOT NULL,
  "enabled" boolean DEFAULT false NOT NULL,
  "encrypted_signing_secret" text NOT NULL,
  "signing_secret_ciphertext_key_id" text,
  "signing_secret_credential_version" integer DEFAULT 1 NOT NULL,
  "encrypted_prev_signing_secret" text,
  "prev_signing_secret_ciphertext_key_id" text,
  "prev_signing_secret_expires_at" timestamp with time zone,
  "allowed_origins_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "theme_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "require_verified_identity" boolean DEFAULT true NOT NULL,
  "max_attachment_bytes" integer DEFAULT 10485760 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "site_web_widgets_org_site_fk"
    FOREIGN KEY ("org_id", "site_id") REFERENCES "sites"("org_id", "id") ON DELETE cascade,
  CONSTRAINT "site_web_widgets_secret_version_ck"
    CHECK ("signing_secret_credential_version" >= 1),
  CONSTRAINT "site_web_widgets_max_attachment_bytes_ck"
    CHECK ("max_attachment_bytes" BETWEEN 1048576 AND 20971520)
);--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS "site_web_widgets_site_id_uq"
  ON "site_web_widgets" ("site_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "site_web_widgets_public_key_uq"
  ON "site_web_widgets" ("public_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_site_web_widgets_org_site"
  ON "site_web_widgets" ("org_id", "site_id");
