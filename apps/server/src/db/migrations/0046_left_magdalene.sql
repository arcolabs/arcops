CREATE TABLE "gsc_oauth_cleanups" (
	"id" serial PRIMARY KEY NOT NULL,
	"cleanup_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer,
	"state_hash" text,
	"encrypted_refresh_token" text,
	"ciphertext_key_id" text,
	"status" text DEFAULT 'revocation_failed' NOT NULL,
	"last_error" text DEFAULT 'oauth_revoke_failed' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "gsc_oauth_cleanups_status_ck" CHECK ("gsc_oauth_cleanups"."status" IN ('revocation_failed', 'disconnected')),
	CONSTRAINT "gsc_oauth_cleanups_credentials_ck" CHECK ("gsc_oauth_cleanups"."status" = 'disconnected' OR "gsc_oauth_cleanups"."encrypted_refresh_token" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "gsc_oauth_cleanups" ADD CONSTRAINT "gsc_oauth_cleanups_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_oauth_cleanups" ADD CONSTRAINT "gsc_oauth_cleanups_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "gsc_oauth_cleanups_uid_uq" ON "gsc_oauth_cleanups" USING btree ("cleanup_uid");--> statement-breakpoint
CREATE INDEX "gsc_oauth_cleanups_org_status_idx" ON "gsc_oauth_cleanups" USING btree ("org_id","status");