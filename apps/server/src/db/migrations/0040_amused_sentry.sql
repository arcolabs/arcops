CREATE TABLE "stripe_account_claim_candidates" (
	"id" serial PRIMARY KEY NOT NULL,
	"ownership_id" integer NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"source_kind" text NOT NULL,
	"source_uid" text NOT NULL,
	"observed_claim_version" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "stripe_claim_candidate_source_uq" UNIQUE("ownership_id","org_id","site_id","source_kind","source_uid"),
	CONSTRAINT "stripe_claim_candidate_source_kind_ck" CHECK ("stripe_account_claim_candidates"."source_kind" IN ('managed', 'legacy')),
	CONSTRAINT "stripe_claim_candidate_status_ck" CHECK ("stripe_account_claim_candidates"."status" IN ('pending', 'selected', 'loser', 'retired')),
	CONSTRAINT "stripe_claim_candidate_version_ck" CHECK ("stripe_account_claim_candidates"."observed_claim_version" >= 0)
);
--> statement-breakpoint
CREATE TABLE "stripe_account_claim_generations" (
	"id" serial PRIMARY KEY NOT NULL,
	"ownership_id" integer NOT NULL,
	"claim_version" integer NOT NULL,
	"org_id" text NOT NULL,
	"active_site_id" integer NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp with time zone,
	CONSTRAINT "stripe_claim_generation_ownership_version_uq" UNIQUE("ownership_id","claim_version"),
	CONSTRAINT "stripe_claim_generation_org_ownership_version_uq" UNIQUE("org_id","ownership_id","claim_version"),
	CONSTRAINT "stripe_claim_generation_version_ck" CHECK ("stripe_account_claim_generations"."claim_version" >= 1),
	CONSTRAINT "stripe_claim_generation_status_ck" CHECK ("stripe_account_claim_generations"."status" IN ('active', 'retired'))
);
--> statement-breakpoint
CREATE TABLE "stripe_account_claim_intents" (
	"id" serial PRIMARY KEY NOT NULL,
	"intent_uid" text NOT NULL,
	"ownership_id" integer NOT NULL,
	"mode" text NOT NULL,
	"expected_claim_version" integer NOT NULL,
	"target_org_id" text NOT NULL,
	"target_site_id" integer NOT NULL,
	"target_candidate_id" integer,
	"candidate_set_digest" text,
	"source_confirmation_hash" text,
	"target_confirmation_hash" text NOT NULL,
	"platform_confirmation_hash" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stripe_claim_intents_mode_ck" CHECK ("stripe_account_claim_intents"."mode" IN ('transfer', 'resolve_conflict')),
	CONSTRAINT "stripe_claim_intents_status_ck" CHECK ("stripe_account_claim_intents"."status" IN ('pending', 'cancelled', 'expired', 'consumed')),
	CONSTRAINT "stripe_claim_intents_version_ck" CHECK ("stripe_account_claim_intents"."expected_claim_version" >= 0)
);
--> statement-breakpoint
CREATE TABLE "stripe_account_mappings" (
	"id" serial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"ownership_id" integer NOT NULL,
	"claim_version" integer NOT NULL,
	"source_kind" text NOT NULL,
	"source_uid" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp with time zone,
	CONSTRAINT "stripe_account_mapping_source_generation_uq" UNIQUE("org_id","source_kind","source_uid","claim_version"),
	CONSTRAINT "stripe_account_mapping_source_kind_ck" CHECK ("stripe_account_mappings"."source_kind" IN ('managed', 'legacy')),
	CONSTRAINT "stripe_account_mapping_status_ck" CHECK ("stripe_account_mappings"."status" IN ('active', 'retired'))
);
--> statement-breakpoint
CREATE TABLE "stripe_account_ownership" (
	"id" serial PRIMARY KEY NOT NULL,
	"provider_account_fingerprint" text NOT NULL,
	"status" text DEFAULT 'claimed' NOT NULL,
	"current_claim_version" integer,
	"claim_version" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stripe_account_ownership_status_ck" CHECK ("stripe_account_ownership"."status" IN ('claimed', 'conflict', 'retired')),
	CONSTRAINT "stripe_account_ownership_claim_version_ck" CHECK ("stripe_account_ownership"."claim_version" >= 0),
	CONSTRAINT "stripe_account_ownership_current_version_ck" CHECK ("stripe_account_ownership"."current_claim_version" IS NULL OR "stripe_account_ownership"."current_claim_version" >= 1),
	CONSTRAINT "stripe_account_ownership_claimed_current_ck" CHECK ("stripe_account_ownership"."status" = 'claimed' AND "stripe_account_ownership"."current_claim_version" IS NOT NULL OR "stripe_account_ownership"."status" <> 'claimed' AND "stripe_account_ownership"."current_claim_version" IS NULL)
);
--> statement-breakpoint
CREATE TABLE "stripe_provider_connections" (
	"id" serial PRIMARY KEY NOT NULL,
	"connection_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"auth_mode" text DEFAULT 'api_token' NOT NULL,
	"encrypted_api_token" text,
	"provider_account_fingerprint" text,
	"external_account_json" jsonb,
	"authorization_version" integer DEFAULT 1 NOT NULL,
	"credential_version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_by_user_id" text,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disconnected_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stripe_provider_connections_org_id_uq" UNIQUE("org_id","id"),
	CONSTRAINT "stripe_provider_connections_auth_mode_ck" CHECK ("stripe_provider_connections"."auth_mode" = 'api_token'),
	CONSTRAINT "stripe_provider_connections_status_ck" CHECK ("stripe_provider_connections"."status" IN ('active', 'error', 'reconnect_required', 'disconnected')),
	CONSTRAINT "stripe_provider_connections_active_token_ck" CHECK ("stripe_provider_connections"."status" <> 'active' OR "stripe_provider_connections"."encrypted_api_token" IS NOT NULL),
	CONSTRAINT "stripe_provider_connections_authorization_version_ck" CHECK ("stripe_provider_connections"."authorization_version" >= 1),
	CONSTRAINT "stripe_provider_connections_credential_version_ck" CHECK ("stripe_provider_connections"."credential_version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "stripe_site_bindings" (
	"id" serial PRIMARY KEY NOT NULL,
	"binding_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"connection_id" integer NOT NULL,
	"ownership_id" integer NOT NULL,
	"claim_version" integer NOT NULL,
	"encrypted_webhook_secret" text,
	"ciphertext_key_id" text,
	"credential_version" integer DEFAULT 1 NOT NULL,
	"binding_version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_health_check_at" timestamp with time zone,
	"last_health_status" text,
	"last_health_error" text,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stripe_site_bindings_org_id_id_uq" UNIQUE("org_id","id"),
	CONSTRAINT "stripe_site_bindings_status_ck" CHECK ("stripe_site_bindings"."status" IN ('active', 'disabled', 'error')),
	CONSTRAINT "stripe_site_bindings_secret_ck" CHECK ("stripe_site_bindings"."status" <> 'active' OR "stripe_site_bindings"."encrypted_webhook_secret" IS NOT NULL),
	CONSTRAINT "stripe_site_bindings_version_ck" CHECK ("stripe_site_bindings"."credential_version" >= 1 AND "stripe_site_bindings"."binding_version" >= 1 AND "stripe_site_bindings"."claim_version" >= 1),
	CONSTRAINT "stripe_site_bindings_health_ck" CHECK ("stripe_site_bindings"."last_health_status" IS NULL OR "stripe_site_bindings"."last_health_status" IN ('ok', 'fail', 'unknown'))
);
--> statement-breakpoint
CREATE TABLE "stripe_webhook_event_reservations" (
	"id" serial PRIMARY KEY NOT NULL,
	"ownership_id" integer NOT NULL,
	"stripe_event_id" text NOT NULL,
	"event_type" text,
	"status" text DEFAULT 'processing' NOT NULL,
	"payload_json" jsonb,
	"error" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	CONSTRAINT "stripe_webhook_reservations_status_ck" CHECK ("stripe_webhook_event_reservations"."status" IN ('processing', 'processed', 'ignored', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "stripe_account_claim_candidates" ADD CONSTRAINT "stripe_account_claim_candidates_ownership_id_stripe_account_ownership_id_fk" FOREIGN KEY ("ownership_id") REFERENCES "public"."stripe_account_ownership"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_account_claim_candidates" ADD CONSTRAINT "stripe_account_claim_candidates_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_account_claim_candidates" ADD CONSTRAINT "stripe_claim_candidate_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_account_claim_generations" ADD CONSTRAINT "stripe_account_claim_generations_ownership_id_stripe_account_ownership_id_fk" FOREIGN KEY ("ownership_id") REFERENCES "public"."stripe_account_ownership"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_account_claim_generations" ADD CONSTRAINT "stripe_account_claim_generations_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_account_claim_generations" ADD CONSTRAINT "stripe_claim_generation_org_site_fk" FOREIGN KEY ("org_id","active_site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_account_claim_intents" ADD CONSTRAINT "stripe_account_claim_intents_ownership_id_stripe_account_ownership_id_fk" FOREIGN KEY ("ownership_id") REFERENCES "public"."stripe_account_ownership"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_account_claim_intents" ADD CONSTRAINT "stripe_account_claim_intents_target_org_id_organization_id_fk" FOREIGN KEY ("target_org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_account_claim_intents" ADD CONSTRAINT "stripe_claim_intents_target_site_fk" FOREIGN KEY ("target_org_id","target_site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_account_mappings" ADD CONSTRAINT "stripe_account_mappings_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_account_mappings" ADD CONSTRAINT "stripe_account_mapping_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_account_mappings" ADD CONSTRAINT "stripe_account_mapping_generation_fk" FOREIGN KEY ("org_id","ownership_id","claim_version") REFERENCES "public"."stripe_account_claim_generations"("org_id","ownership_id","claim_version") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_provider_connections" ADD CONSTRAINT "stripe_provider_connections_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_provider_connections" ADD CONSTRAINT "stripe_provider_connections_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_site_bindings" ADD CONSTRAINT "stripe_site_bindings_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_site_bindings" ADD CONSTRAINT "stripe_site_bindings_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_site_bindings" ADD CONSTRAINT "stripe_site_bindings_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_site_bindings" ADD CONSTRAINT "stripe_site_bindings_org_connection_fk" FOREIGN KEY ("org_id","connection_id") REFERENCES "public"."stripe_provider_connections"("org_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_site_bindings" ADD CONSTRAINT "stripe_site_bindings_org_generation_fk" FOREIGN KEY ("org_id","ownership_id","claim_version") REFERENCES "public"."stripe_account_claim_generations"("org_id","ownership_id","claim_version") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_webhook_event_reservations" ADD CONSTRAINT "stripe_webhook_event_reservations_ownership_id_stripe_account_ownership_id_fk" FOREIGN KEY ("ownership_id") REFERENCES "public"."stripe_account_ownership"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "stripe_claim_candidate_ownership_idx" ON "stripe_account_claim_candidates" USING btree ("ownership_id","status");--> statement-breakpoint
CREATE INDEX "stripe_claim_generation_active_idx" ON "stripe_account_claim_generations" USING btree ("ownership_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "stripe_claim_intents_uid_uq" ON "stripe_account_claim_intents" USING btree ("intent_uid");--> statement-breakpoint
CREATE INDEX "stripe_claim_intents_expiry_idx" ON "stripe_account_claim_intents" USING btree ("expires_at","status");--> statement-breakpoint
CREATE UNIQUE INDEX "stripe_account_mapping_active_source_uq" ON "stripe_account_mappings" USING btree ("org_id","source_kind","source_uid") WHERE "stripe_account_mappings"."status" = 'active';--> statement-breakpoint
CREATE INDEX "stripe_account_mapping_runtime_idx" ON "stripe_account_mappings" USING btree ("ownership_id","claim_version","status");--> statement-breakpoint
CREATE UNIQUE INDEX "stripe_account_ownership_fingerprint_uq" ON "stripe_account_ownership" USING btree ("provider_account_fingerprint");--> statement-breakpoint
CREATE INDEX "stripe_account_ownership_status_idx" ON "stripe_account_ownership" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "stripe_provider_connections_uid_uq" ON "stripe_provider_connections" USING btree ("connection_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "stripe_provider_connections_org_fingerprint_uq" ON "stripe_provider_connections" USING btree ("org_id","provider_account_fingerprint") WHERE "stripe_provider_connections"."status" = 'active' AND "stripe_provider_connections"."provider_account_fingerprint" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "stripe_provider_connections_org_status_idx" ON "stripe_provider_connections" USING btree ("org_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "stripe_site_bindings_uid_uq" ON "stripe_site_bindings" USING btree ("binding_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "stripe_site_bindings_active_site_uq" ON "stripe_site_bindings" USING btree ("site_id") WHERE "stripe_site_bindings"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "stripe_webhook_reservations_ownership_event_uq" ON "stripe_webhook_event_reservations" USING btree ("ownership_id","stripe_event_id");--> statement-breakpoint
CREATE INDEX "stripe_webhook_reservations_received_idx" ON "stripe_webhook_event_reservations" USING btree ("ownership_id","received_at");