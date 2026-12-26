CREATE TABLE "bing_oauth_sessions" (
	"state_hash" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"user_id" text NOT NULL,
	"site_id" integer,
	"encrypted_code_verifier" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bing_provider_connections" (
	"id" serial PRIMARY KEY NOT NULL,
	"connection_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"auth_mode" text DEFAULT 'oauth' NOT NULL,
	"encrypted_credentials" text,
	"scopes_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"provider_account_fingerprint" text,
	"authorization_version" integer DEFAULT 1 NOT NULL,
	"credential_version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"external_account_json" jsonb,
	"last_health_check_at" timestamp with time zone,
	"last_health_status" text,
	"last_health_error" text,
	"created_by_user_id" text,
	"disconnected_at" timestamp with time zone,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bing_provider_connections_org_id_uq" UNIQUE("org_id","id"),
	CONSTRAINT "bing_provider_connections_auth_mode_ck" CHECK ("bing_provider_connections"."auth_mode" IN ('oauth', 'api_token')),
	CONSTRAINT "bing_provider_connections_status_ck" CHECK ("bing_provider_connections"."status" IN ('active', 'reconnect_required', 'error', 'disconnected')),
	CONSTRAINT "bing_provider_connections_health_ck" CHECK ("bing_provider_connections"."last_health_status" IS NULL OR "bing_provider_connections"."last_health_status" IN ('ok', 'fail', 'unknown')),
	CONSTRAINT "bing_provider_connections_active_credentials_ck" CHECK ("bing_provider_connections"."status" <> 'active' OR "bing_provider_connections"."encrypted_credentials" IS NOT NULL),
	CONSTRAINT "bing_provider_connections_authorization_version_ck" CHECK ("bing_provider_connections"."authorization_version" >= 1),
	CONSTRAINT "bing_provider_connections_credential_version_ck" CHECK ("bing_provider_connections"."credential_version" >= 1),
	CONSTRAINT "bing_provider_connections_scopes_ck" CHECK (jsonb_typeof("bing_provider_connections"."scopes_json") = 'array' AND jsonb_array_length("bing_provider_connections"."scopes_json") <= 50)
);
--> statement-breakpoint
CREATE TABLE "bing_site_bindings" (
	"id" serial PRIMARY KEY NOT NULL,
	"binding_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"connection_id" integer NOT NULL,
	"bing_site_url" text NOT NULL,
	"binding_version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"last_sync_at" timestamp with time zone,
	"last_health_check_at" timestamp with time zone,
	"last_health_status" text,
	"last_health_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bing_site_bindings_binding_version_ck" CHECK ("bing_site_bindings"."binding_version" >= 1),
	CONSTRAINT "bing_site_bindings_status_ck" CHECK ("bing_site_bindings"."status" IN ('draft', 'pending', 'active', 'error', 'disabled')),
	CONSTRAINT "bing_site_bindings_health_ck" CHECK ("bing_site_bindings"."last_health_status" IS NULL OR "bing_site_bindings"."last_health_status" IN ('ok', 'fail', 'unknown')),
	CONSTRAINT "bing_site_bindings_url_ck" CHECK (length("bing_site_bindings"."bing_site_url") BETWEEN 1 AND 2048)
);
--> statement-breakpoint
CREATE TABLE "indexnow_site_credentials" (
	"id" serial PRIMARY KEY NOT NULL,
	"credential_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"encrypted_key" text,
	"key_file_url" text,
	"credential_version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"last_verified_at" timestamp with time zone,
	"last_health_status" text,
	"last_health_error" text,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "indexnow_site_credentials_org_id_uq" UNIQUE("org_id","id"),
	CONSTRAINT "indexnow_site_credentials_status_ck" CHECK ("indexnow_site_credentials"."status" IN ('pending', 'active', 'error', 'disabled')),
	CONSTRAINT "indexnow_site_credentials_version_ck" CHECK ("indexnow_site_credentials"."credential_version" >= 1),
	CONSTRAINT "indexnow_site_credentials_active_key_ck" CHECK ("indexnow_site_credentials"."status" <> 'active' OR ("indexnow_site_credentials"."encrypted_key" IS NOT NULL AND "indexnow_site_credentials"."key_file_url" IS NOT NULL)),
	CONSTRAINT "indexnow_site_credentials_health_ck" CHECK ("indexnow_site_credentials"."last_health_status" IS NULL OR "indexnow_site_credentials"."last_health_status" IN ('ok', 'fail', 'unknown'))
);
--> statement-breakpoint
CREATE TABLE "indexnow_submissions" (
	"id" serial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"credential_id" integer NOT NULL,
	"credential_version" integer NOT NULL,
	"url_count" integer NOT NULL,
	"response_status" integer,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "indexnow_submissions_url_count_ck" CHECK ("indexnow_submissions"."url_count" BETWEEN 1 AND 10000),
	CONSTRAINT "indexnow_submissions_status_ck" CHECK ("indexnow_submissions"."status" IN ('pending', 'accepted', 'rejected', 'failed', 'retired'))
);
--> statement-breakpoint
ALTER TABLE "bing_oauth_sessions" ADD CONSTRAINT "bing_oauth_sessions_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_oauth_sessions" ADD CONSTRAINT "bing_oauth_sessions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_oauth_sessions" ADD CONSTRAINT "bing_oauth_sessions_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_provider_connections" ADD CONSTRAINT "bing_provider_connections_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_provider_connections" ADD CONSTRAINT "bing_provider_connections_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_site_bindings" ADD CONSTRAINT "bing_site_bindings_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_site_bindings" ADD CONSTRAINT "bing_site_bindings_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_site_bindings" ADD CONSTRAINT "bing_site_bindings_org_connection_fk" FOREIGN KEY ("org_id","connection_id") REFERENCES "public"."bing_provider_connections"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "indexnow_site_credentials" ADD CONSTRAINT "indexnow_site_credentials_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "indexnow_site_credentials" ADD CONSTRAINT "indexnow_site_credentials_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "indexnow_site_credentials" ADD CONSTRAINT "indexnow_site_credentials_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "indexnow_submissions" ADD CONSTRAINT "indexnow_submissions_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "indexnow_submissions" ADD CONSTRAINT "indexnow_submissions_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "indexnow_submissions" ADD CONSTRAINT "indexnow_submissions_org_credential_fk" FOREIGN KEY ("org_id","credential_id") REFERENCES "public"."indexnow_site_credentials"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "bing_oauth_sessions_expiry_idx" ON "bing_oauth_sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "bing_oauth_sessions_org_user_idx" ON "bing_oauth_sessions" USING btree ("org_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "bing_provider_connections_uid_uq" ON "bing_provider_connections" USING btree ("connection_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "bing_provider_connections_org_fingerprint_uq" ON "bing_provider_connections" USING btree ("org_id","provider_account_fingerprint") WHERE "bing_provider_connections"."provider_account_fingerprint" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "bing_provider_connections_org_status" ON "bing_provider_connections" USING btree ("org_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "bing_site_bindings_uid_uq" ON "bing_site_bindings" USING btree ("binding_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "bing_site_bindings_site_uq" ON "bing_site_bindings" USING btree ("site_id");--> statement-breakpoint
CREATE INDEX "bing_site_bindings_org_connection" ON "bing_site_bindings" USING btree ("org_id","connection_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "indexnow_site_credentials_uid_uq" ON "indexnow_site_credentials" USING btree ("credential_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "indexnow_site_credentials_site_uq" ON "indexnow_site_credentials" USING btree ("site_id");--> statement-breakpoint
CREATE INDEX "indexnow_site_credentials_org_status" ON "indexnow_site_credentials" USING btree ("org_id","status");