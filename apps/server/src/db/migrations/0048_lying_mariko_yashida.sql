CREATE TABLE "email_oauth_cleanups" (
	"id" serial PRIMARY KEY NOT NULL,
	"cleanup_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"provider" text NOT NULL,
	"token_type" text NOT NULL,
	"encrypted_token" text,
	"ciphertext_key_id" text,
	"status" text DEFAULT 'revocation_failed' NOT NULL,
	"last_error" text DEFAULT 'oauth_revoke_failed' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "email_oauth_cleanups_provider_ck" CHECK ("email_oauth_cleanups"."provider" IN ('resend', 'cloudflare_email')),
	CONSTRAINT "email_oauth_cleanups_token_type_ck" CHECK ("email_oauth_cleanups"."token_type" IN ('refresh_token', 'access_token')),
	CONSTRAINT "email_oauth_cleanups_status_ck" CHECK ("email_oauth_cleanups"."status" IN ('revocation_failed', 'disconnected')),
	CONSTRAINT "email_oauth_cleanups_credentials_ck" CHECK ("email_oauth_cleanups"."status" = 'disconnected' OR "email_oauth_cleanups"."encrypted_token" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "email_oauth_sessions" ADD COLUMN "authorization_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "email_oauth_cleanups" ADD CONSTRAINT "email_oauth_cleanups_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "email_oauth_cleanups_uid_uq" ON "email_oauth_cleanups" USING btree ("cleanup_uid");--> statement-breakpoint
CREATE INDEX "email_oauth_cleanups_org_status_idx" ON "email_oauth_cleanups" USING btree ("org_id","status");--> statement-breakpoint
ALTER TABLE "email_oauth_sessions" ADD CONSTRAINT "email_oauth_sessions_authorization_version_ck" CHECK ("email_oauth_sessions"."authorization_version" >= 1);