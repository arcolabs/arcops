CREATE TABLE "yandex_provider_connections" (
	"id" serial PRIMARY KEY NOT NULL,
	"connection_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"auth_mode" text DEFAULT 'api_token' NOT NULL,
	"encrypted_credentials" text,
	"ciphertext_key_id" text,
	"scopes_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"provider_account_fingerprint" text,
	"yandex_user_id" text,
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
	CONSTRAINT "yandex_provider_connections_org_id_uq" UNIQUE("org_id","id"),
	CONSTRAINT "yandex_provider_connections_auth_mode_ck" CHECK ("yandex_provider_connections"."auth_mode" IN ('oauth', 'api_token')),
	CONSTRAINT "yandex_provider_connections_status_ck" CHECK ("yandex_provider_connections"."status" IN ('active', 'reconnect_required', 'error', 'disconnecting', 'revocation_failed', 'disconnected')),
	CONSTRAINT "yandex_provider_connections_health_ck" CHECK ("yandex_provider_connections"."last_health_status" IS NULL OR "yandex_provider_connections"."last_health_status" IN ('ok', 'fail', 'unknown')),
	CONSTRAINT "yandex_provider_connections_active_credentials_ck" CHECK ("yandex_provider_connections"."status" <> 'active' OR "yandex_provider_connections"."encrypted_credentials" IS NOT NULL),
	CONSTRAINT "yandex_provider_connections_authorization_version_ck" CHECK ("yandex_provider_connections"."authorization_version" >= 1),
	CONSTRAINT "yandex_provider_connections_credential_version_ck" CHECK ("yandex_provider_connections"."credential_version" >= 1),
	CONSTRAINT "yandex_provider_connections_scopes_ck" CHECK (jsonb_typeof("yandex_provider_connections"."scopes_json") = 'array' AND jsonb_array_length("yandex_provider_connections"."scopes_json") <= 50)
);
--> statement-breakpoint
CREATE TABLE "yandex_site_bindings" (
	"id" serial PRIMARY KEY NOT NULL,
	"binding_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"connection_id" integer NOT NULL,
	"yandex_host_id" text NOT NULL,
	"yandex_host_url" text NOT NULL,
	"binding_version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"snapshot_json" jsonb,
	"last_sync_at" timestamp with time zone,
	"last_health_check_at" timestamp with time zone,
	"last_health_status" text,
	"last_health_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "yandex_site_bindings_org_site_id_uq" UNIQUE("org_id","site_id","id"),
	CONSTRAINT "yandex_site_bindings_binding_version_ck" CHECK ("yandex_site_bindings"."binding_version" >= 1),
	CONSTRAINT "yandex_site_bindings_status_ck" CHECK ("yandex_site_bindings"."status" IN ('draft', 'active', 'error', 'disabled')),
	CONSTRAINT "yandex_site_bindings_health_ck" CHECK ("yandex_site_bindings"."last_health_status" IS NULL OR "yandex_site_bindings"."last_health_status" IN ('ok', 'fail', 'unknown')),
	CONSTRAINT "yandex_site_bindings_host_id_ck" CHECK (length("yandex_site_bindings"."yandex_host_id") BETWEEN 1 AND 512),
	CONSTRAINT "yandex_site_bindings_host_url_ck" CHECK (length("yandex_site_bindings"."yandex_host_url") BETWEEN 1 AND 2048)
);
--> statement-breakpoint
ALTER TABLE "ops_issues" DROP CONSTRAINT "ops_issues_kind_ck";--> statement-breakpoint
ALTER TABLE "yandex_provider_connections" ADD CONSTRAINT "yandex_provider_connections_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "yandex_provider_connections" ADD CONSTRAINT "yandex_provider_connections_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "yandex_site_bindings" ADD CONSTRAINT "yandex_site_bindings_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "yandex_site_bindings" ADD CONSTRAINT "yandex_site_bindings_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "yandex_site_bindings" ADD CONSTRAINT "yandex_site_bindings_org_connection_fk" FOREIGN KEY ("org_id","connection_id") REFERENCES "public"."yandex_provider_connections"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "yandex_provider_connections_uid_uq" ON "yandex_provider_connections" USING btree ("connection_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "yandex_provider_connections_org_fingerprint_uq" ON "yandex_provider_connections" USING btree ("org_id","provider_account_fingerprint") WHERE "yandex_provider_connections"."status" = 'active' AND "yandex_provider_connections"."provider_account_fingerprint" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "yandex_provider_connections_org_status" ON "yandex_provider_connections" USING btree ("org_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "yandex_site_bindings_uid_uq" ON "yandex_site_bindings" USING btree ("binding_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "yandex_site_bindings_org_site_uq" ON "yandex_site_bindings" USING btree ("org_id","site_id");--> statement-breakpoint
CREATE INDEX "yandex_site_bindings_org_connection" ON "yandex_site_bindings" USING btree ("org_id","connection_id","status");--> statement-breakpoint
ALTER TABLE "ops_issues" ADD CONSTRAINT "ops_issues_kind_ck" CHECK ("ops_issues"."kind" IN ('revenue_anomaly', 'gsc_drop', 'url_probe', 'fact_sheet_stale', 'integration_health', 'support_pattern', 'authority_broken_backlink', 'yandex_site_problem', 'manual'));