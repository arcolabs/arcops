CREATE TABLE "bing_submissions" (
	"id" serial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"binding_id" integer NOT NULL,
	"connection_id" integer NOT NULL,
	"authorization_version" integer NOT NULL,
	"credential_version" integer NOT NULL,
	"binding_version" integer NOT NULL,
	"urls_json" jsonb NOT NULL,
	"response_status" integer,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "bing_submissions_url_count_ck" CHECK (jsonb_typeof("bing_submissions"."urls_json") = 'array' AND jsonb_array_length("bing_submissions"."urls_json") BETWEEN 1 AND 500),
	CONSTRAINT "bing_submissions_status_ck" CHECK ("bing_submissions"."status" IN ('pending', 'accepted', 'rejected', 'failed', 'retired')),
	CONSTRAINT "bing_submissions_versions_ck" CHECK ("bing_submissions"."authorization_version" >= 1 AND "bing_submissions"."credential_version" >= 1 AND "bing_submissions"."binding_version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "indexnow_site_credentials" RENAME COLUMN "key_file_url" TO "verification_url";--> statement-breakpoint
ALTER TABLE "indexnow_site_credentials" DROP CONSTRAINT "indexnow_site_credentials_active_key_ck";--> statement-breakpoint
ALTER TABLE "indexnow_submissions" DROP CONSTRAINT "indexnow_submissions_org_credential_fk";
--> statement-breakpoint
DROP INDEX "bing_provider_connections_org_fingerprint_uq";--> statement-breakpoint
ALTER TABLE "indexnow_site_credentials" ADD COLUMN "ciphertext_key_id" text;--> statement-breakpoint
ALTER TABLE "indexnow_site_credentials" ADD COLUMN "authorization_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "indexnow_submissions" ADD COLUMN "authorization_version" integer NOT NULL;--> statement-breakpoint
ALTER TABLE "indexnow_submissions" ADD COLUMN "urls_json" jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "bing_site_bindings" ADD CONSTRAINT "bing_site_bindings_org_site_id_uq" UNIQUE("org_id","site_id","id");--> statement-breakpoint
ALTER TABLE "indexnow_site_credentials" ADD CONSTRAINT "indexnow_site_credentials_org_site_id_uq" UNIQUE("org_id","site_id","id");--> statement-breakpoint
ALTER TABLE "bing_submissions" ADD CONSTRAINT "bing_submissions_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_submissions" ADD CONSTRAINT "bing_submissions_org_site_binding_fk" FOREIGN KEY ("org_id","site_id","binding_id") REFERENCES "public"."bing_site_bindings"("org_id","site_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_submissions" ADD CONSTRAINT "bing_submissions_org_connection_fk" FOREIGN KEY ("org_id","connection_id") REFERENCES "public"."bing_provider_connections"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "indexnow_submissions" ADD CONSTRAINT "indexnow_submissions_org_site_credential_fk" FOREIGN KEY ("org_id","site_id","credential_id") REFERENCES "public"."indexnow_site_credentials"("org_id","site_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "bing_provider_connections_org_fingerprint_uq" ON "bing_provider_connections" USING btree ("org_id","provider_account_fingerprint") WHERE "bing_provider_connections"."status" = 'active' AND "bing_provider_connections"."provider_account_fingerprint" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "indexnow_site_credentials" ADD CONSTRAINT "indexnow_site_credentials_authorization_version_ck" CHECK ("indexnow_site_credentials"."authorization_version" >= 1);--> statement-breakpoint
ALTER TABLE "indexnow_site_credentials" ADD CONSTRAINT "indexnow_site_credentials_active_key_ck" CHECK ("indexnow_site_credentials"."status" <> 'active' OR ("indexnow_site_credentials"."encrypted_key" IS NOT NULL AND "indexnow_site_credentials"."verification_url" IS NOT NULL AND "indexnow_site_credentials"."ciphertext_key_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "indexnow_submissions" ADD CONSTRAINT "indexnow_submissions_urls_ck" CHECK (jsonb_typeof("indexnow_submissions"."urls_json") = 'array' AND jsonb_array_length("indexnow_submissions"."urls_json") = "indexnow_submissions"."url_count");
