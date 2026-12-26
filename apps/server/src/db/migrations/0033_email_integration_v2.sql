CREATE TABLE "email_oauth_sessions" (
	"state_hash" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"org_id" text NOT NULL,
	"user_id" text NOT NULL,
	"encrypted_code_verifier" text NOT NULL,
	"redirect_uri" text NOT NULL,
	"return_to" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_oauth_sessions_provider_ck" CHECK ("email_oauth_sessions"."provider" IN ('resend', 'cloudflare_email')),
	CONSTRAINT "email_oauth_sessions_return_to_ck" CHECK ("email_oauth_sessions"."return_to" LIKE '/%' AND "email_oauth_sessions"."return_to" NOT LIKE '//%' AND length("email_oauth_sessions"."return_to") <= 2048)
);
--> statement-breakpoint
CREATE TABLE "email_provider_connections" (
	"id" serial PRIMARY KEY NOT NULL,
	"connection_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"provider" text NOT NULL,
	"auth_mode" text DEFAULT 'oauth' NOT NULL,
	"encrypted_credentials" text,
	"scopes_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"token_expires_at" timestamp with time zone,
	"external_account_json" jsonb,
	"authorization_version" integer DEFAULT 1 NOT NULL,
	"credential_version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_health_check_at" timestamp with time zone,
	"last_health_status" text,
	"last_health_error" text,
	"created_by_user_id" text,
	"disconnected_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_provider_connections_org_id_uq" UNIQUE("org_id","id"),
	CONSTRAINT "email_provider_connections_provider_ck" CHECK ("email_provider_connections"."provider" IN ('resend', 'cloudflare_email')),
	CONSTRAINT "email_provider_connections_auth_mode_ck" CHECK ("email_provider_connections"."auth_mode" IN ('oauth', 'api_token')),
	CONSTRAINT "email_provider_connections_status_ck" CHECK ("email_provider_connections"."status" IN ('active', 'reconnect_required', 'error', 'disconnected')),
	CONSTRAINT "email_provider_connections_health_ck" CHECK ("email_provider_connections"."last_health_status" IS NULL OR "email_provider_connections"."last_health_status" IN ('ok', 'fail', 'unknown')),
	CONSTRAINT "email_provider_connections_active_credentials_ck" CHECK ("email_provider_connections"."status" <> 'active' OR "email_provider_connections"."encrypted_credentials" IS NOT NULL),
	CONSTRAINT "email_provider_connections_authorization_version_ck" CHECK ("email_provider_connections"."authorization_version" >= 1),
	CONSTRAINT "email_provider_connections_credential_version_ck" CHECK ("email_provider_connections"."credential_version" >= 1),
	CONSTRAINT "email_provider_connections_scopes_ck" CHECK (jsonb_typeof("email_provider_connections"."scopes_json") = 'array' AND jsonb_array_length("email_provider_connections"."scopes_json") <= 50)
);
--> statement-breakpoint
CREATE TABLE "email_site_channels" (
	"id" serial PRIMARY KEY NOT NULL,
	"channel_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"direction" text NOT NULL,
	"connection_id" integer NOT NULL,
	"address" text NOT NULL,
	"domain" text NOT NULL,
	"binding_version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"provider_resource_json" jsonb,
	"dns_records_json" jsonb,
	"last_health_check_at" timestamp with time zone,
	"last_health_status" text,
	"last_health_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_site_channels_direction_ck" CHECK ("email_site_channels"."direction" IN ('send', 'receive')),
	CONSTRAINT "email_site_channels_binding_version_ck" CHECK ("email_site_channels"."binding_version" >= 1),
	CONSTRAINT "email_site_channels_status_ck" CHECK ("email_site_channels"."status" IN ('draft', 'pending_dns', 'pending_provider', 'active', 'error', 'disabled')),
	CONSTRAINT "email_site_channels_health_ck" CHECK ("email_site_channels"."last_health_status" IS NULL OR "email_site_channels"."last_health_status" IN ('ok', 'fail', 'unknown')),
	CONSTRAINT "email_site_channels_address_lower_ck" CHECK ("email_site_channels"."address" = lower("email_site_channels"."address")),
	CONSTRAINT "email_site_channels_domain_lower_ck" CHECK ("email_site_channels"."domain" = lower("email_site_channels"."domain")),
	CONSTRAINT "email_site_channels_address_domain_ck" CHECK (length("email_site_channels"."address") BETWEEN 3 AND 320 AND length("email_site_channels"."domain") BETWEEN 1 AND 253 AND split_part("email_site_channels"."address", '@', 2) = "email_site_channels"."domain")
);
--> statement-breakpoint
ALTER TABLE "inbox_outbound_deliveries" ADD COLUMN "provider_binding_key" text;--> statement-breakpoint
ALTER TABLE "inbox_outbound_deliveries" ADD COLUMN "provider_event_status" text;--> statement-breakpoint
ALTER TABLE "inbox_outbound_deliveries" ADD COLUMN "provider_event_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "inbox_outbound_deliveries" ADD COLUMN "provider_event_json" jsonb;--> statement-breakpoint
ALTER TABLE "sites" ADD CONSTRAINT "sites_org_id_id_uq" UNIQUE("org_id","id");--> statement-breakpoint
ALTER TABLE "email_oauth_sessions" ADD CONSTRAINT "email_oauth_sessions_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_oauth_sessions" ADD CONSTRAINT "email_oauth_sessions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_provider_connections" ADD CONSTRAINT "email_provider_connections_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_provider_connections" ADD CONSTRAINT "email_provider_connections_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_site_channels" ADD CONSTRAINT "email_site_channels_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_site_channels" ADD CONSTRAINT "email_site_channels_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_site_channels" ADD CONSTRAINT "email_site_channels_org_connection_fk" FOREIGN KEY ("org_id","connection_id") REFERENCES "public"."email_provider_connections"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "email_oauth_sessions_expiry" ON "email_oauth_sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "email_oauth_sessions_org_user" ON "email_oauth_sessions" USING btree ("org_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_provider_connections_uid_uq" ON "email_provider_connections" USING btree ("connection_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "email_provider_connections_org_provider_uq" ON "email_provider_connections" USING btree ("org_id","provider");--> statement-breakpoint
CREATE INDEX "email_provider_connections_org_status" ON "email_provider_connections" USING btree ("org_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "email_site_channels_uid_uq" ON "email_site_channels" USING btree ("channel_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "email_site_channels_site_direction_uq" ON "email_site_channels" USING btree ("site_id","direction");--> statement-breakpoint
CREATE UNIQUE INDEX "email_site_channels_org_receive_address_uq" ON "email_site_channels" USING btree ("org_id",lower("address")) WHERE "email_site_channels"."direction" = 'receive' AND "email_site_channels"."status" <> 'disabled';--> statement-breakpoint
CREATE INDEX "email_site_channels_connection" ON "email_site_channels" USING btree ("connection_id","status");--> statement-breakpoint
CREATE INDEX "email_site_channels_org_site" ON "email_site_channels" USING btree ("org_id","site_id");--> statement-breakpoint
ALTER TABLE "inbox_outbound_deliveries" ADD CONSTRAINT "inbox_outbound_deliveries_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
CREATE INDEX "inbox_outbound_deliveries_provider_message" ON "inbox_outbound_deliveries" USING btree ("provider","provider_message_id");--> statement-breakpoint
ALTER TABLE "inbox_outbound_deliveries" ADD CONSTRAINT "inbox_outbound_deliveries_provider_event_status_ck" CHECK ("inbox_outbound_deliveries"."provider_event_status" IS NULL OR "inbox_outbound_deliveries"."provider_event_status" IN ('delivered', 'bounced', 'failed', 'complained'));--> statement-breakpoint
ALTER TABLE "inbox_outbound_deliveries" ADD CONSTRAINT "inbox_outbound_deliveries_binding_length_ck" CHECK ("inbox_outbound_deliveries"."provider_binding_key" IS NULL OR length("inbox_outbound_deliveries"."provider_binding_key") BETWEEN 1 AND 256);--> statement-breakpoint
ALTER TABLE "inbox_outbound_deliveries" ADD CONSTRAINT "inbox_outbound_deliveries_executable_binding_ck" CHECK ("inbox_outbound_deliveries"."status" NOT IN ('queued', 'sending') OR "inbox_outbound_deliveries"."provider_binding_key" IS NOT NULL);
