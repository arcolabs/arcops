ALTER TABLE "gsc_oauth_sessions" ADD COLUMN IF NOT EXISTS "target_connection_uid" text;--> statement-breakpoint
ALTER TABLE "email_oauth_sessions" ADD COLUMN IF NOT EXISTS "target_connection_uid" text;--> statement-breakpoint
ALTER TABLE "email_provider_connections" ADD COLUMN IF NOT EXISTS "provider_account_key" text;--> statement-breakpoint
UPDATE "email_provider_connections"
SET "provider_account_key" = COALESCE(
  NULLIF(
    CASE
      WHEN "provider" = 'cloudflare_email'
        AND jsonb_typeof("external_account_json"->'accounts') = 'array'
        AND jsonb_array_length("external_account_json"->'accounts') > 0
      THEN (
        SELECT string_agg(acct_id, ',' ORDER BY acct_id)
        FROM (
          SELECT DISTINCT elem->>'id' AS acct_id
          FROM jsonb_array_elements("external_account_json"->'accounts') AS elem
          WHERE NULLIF(elem->>'id', '') IS NOT NULL
        ) sub
      )
      ELSE NULL
    END,
    ''
  ),
  "connection_uid"
)
WHERE "provider_account_key" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "gsc_workspace_connections_org_email_uq" ON "gsc_workspace_connections" USING btree ("org_id",lower("google_email")) WHERE "gsc_workspace_connections"."status" <> 'disconnected' AND "gsc_workspace_connections"."google_email" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "email_provider_connections_org_provider_acct_uq" ON "email_provider_connections" USING btree ("org_id","provider","provider_account_key") WHERE "email_provider_connections"."status" <> 'disconnected' AND "email_provider_connections"."provider_account_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_email_provider_connections_org_provider" ON "email_provider_connections" USING btree ("org_id","provider","status");
