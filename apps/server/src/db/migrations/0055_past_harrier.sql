CREATE TABLE "github_install_sessions" (
	"state_hash" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"user_id" text NOT NULL,
	"site_id" integer,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "github_site_bindings" (
	"site_id" integer PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"connection_id" integer NOT NULL,
	"repository_id" text NOT NULL,
	"repository_full_name" text NOT NULL,
	"repository_html_url" text NOT NULL,
	"default_branch" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"binding_version" integer DEFAULT 1 NOT NULL,
	"last_verified_at" timestamp with time zone,
	"last_error" text,
	"linked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_site_bindings_repository_id_len_ck" CHECK (length("github_site_bindings"."repository_id") BETWEEN 1 AND 32),
	CONSTRAINT "github_site_bindings_repository_name_len_ck" CHECK (length("github_site_bindings"."repository_full_name") BETWEEN 3 AND 201),
	CONSTRAINT "github_site_bindings_repository_url_len_ck" CHECK (length("github_site_bindings"."repository_html_url") BETWEEN 1 AND 500),
	CONSTRAINT "github_site_bindings_default_branch_len_ck" CHECK (length("github_site_bindings"."default_branch") BETWEEN 1 AND 200),
	CONSTRAINT "github_site_bindings_status_ck" CHECK ("github_site_bindings"."status" IN ('active', 'error', 'disabled')),
	CONSTRAINT "github_site_bindings_version_ck" CHECK ("github_site_bindings"."binding_version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "github_webhook_deliveries" (
	"delivery_id" text PRIMARY KEY NOT NULL,
	"event_name" text NOT NULL,
	"action" text,
	"installation_id" text,
	"status" text NOT NULL,
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	CONSTRAINT "github_webhook_deliveries_id_len_ck" CHECK (length("github_webhook_deliveries"."delivery_id") BETWEEN 1 AND 100),
	CONSTRAINT "github_webhook_deliveries_event_len_ck" CHECK (length("github_webhook_deliveries"."event_name") BETWEEN 1 AND 100),
	CONSTRAINT "github_webhook_deliveries_status_ck" CHECK ("github_webhook_deliveries"."status" IN ('processed', 'ignored'))
);
--> statement-breakpoint
CREATE TABLE "github_workspace_connections" (
	"id" serial PRIMARY KEY NOT NULL,
	"connection_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"installation_id" text NOT NULL,
	"account_login" text NOT NULL,
	"account_id" text NOT NULL,
	"account_type" text NOT NULL,
	"repository_selection" text NOT NULL,
	"permissions" jsonb NOT NULL,
	"events" jsonb NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_health_check_at" timestamp with time zone,
	"last_health_status" text,
	"last_health_error" text,
	"created_by_user_id" text,
	"suspended_at" timestamp with time zone,
	"disconnected_at" timestamp with time zone,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_workspace_connections_installation_len_ck" CHECK (length("github_workspace_connections"."installation_id") BETWEEN 1 AND 32),
	CONSTRAINT "github_workspace_connections_account_login_len_ck" CHECK (length("github_workspace_connections"."account_login") BETWEEN 1 AND 100),
	CONSTRAINT "github_workspace_connections_account_id_len_ck" CHECK (length("github_workspace_connections"."account_id") BETWEEN 1 AND 32),
	CONSTRAINT "github_workspace_connections_account_type_ck" CHECK ("github_workspace_connections"."account_type" IN ('Organization', 'User')),
	CONSTRAINT "github_workspace_connections_repository_selection_ck" CHECK ("github_workspace_connections"."repository_selection" IN ('all', 'selected')),
	CONSTRAINT "github_workspace_connections_permissions_object_ck" CHECK (jsonb_typeof("github_workspace_connections"."permissions") = 'object'),
	CONSTRAINT "github_workspace_connections_events_array_ck" CHECK (jsonb_typeof("github_workspace_connections"."events") = 'array'),
	CONSTRAINT "github_workspace_connections_status_ck" CHECK ("github_workspace_connections"."status" IN ('active', 'suspended', 'reconnect_required', 'error', 'disconnected')),
	CONSTRAINT "github_workspace_connections_health_ck" CHECK ("github_workspace_connections"."last_health_status" IS NULL OR "github_workspace_connections"."last_health_status" IN ('ok', 'fail', 'unknown'))
);
--> statement-breakpoint
ALTER TABLE "github_install_sessions" ADD CONSTRAINT "github_install_sessions_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_install_sessions" ADD CONSTRAINT "github_install_sessions_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_install_sessions" ADD CONSTRAINT "github_install_sessions_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_site_bindings" ADD CONSTRAINT "github_site_bindings_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "github_workspace_connections_org_id_uq" ON "github_workspace_connections" USING btree ("org_id","id");--> statement-breakpoint
ALTER TABLE "github_site_bindings" ADD CONSTRAINT "github_site_bindings_org_connection_fk" FOREIGN KEY ("org_id","connection_id") REFERENCES "public"."github_workspace_connections"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_workspace_connections" ADD CONSTRAINT "github_workspace_connections_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_workspace_connections" ADD CONSTRAINT "github_workspace_connections_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "github_install_sessions_expiry_idx" ON "github_install_sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "github_install_sessions_org_user_idx" ON "github_install_sessions" USING btree ("org_id","user_id");--> statement-breakpoint
CREATE INDEX "github_site_bindings_org_connection_idx" ON "github_site_bindings" USING btree ("org_id","connection_id");--> statement-breakpoint
CREATE INDEX "github_webhook_deliveries_installation_idx" ON "github_webhook_deliveries" USING btree ("installation_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "github_workspace_connections_uid_uq" ON "github_workspace_connections" USING btree ("connection_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "github_workspace_connections_installation_uq" ON "github_workspace_connections" USING btree ("installation_id");--> statement-breakpoint
CREATE INDEX "github_workspace_connections_org_status_idx" ON "github_workspace_connections" USING btree ("org_id","status");
