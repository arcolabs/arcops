CREATE TABLE "growth_experiments" (
	"id" serial PRIMARY KEY NOT NULL,
	"experiment_uid" text NOT NULL,
	"site_id" integer NOT NULL,
	"lifecycle_definition_id" integer NOT NULL,
	"idempotency_key" text,
	"idempotency_fingerprint" text,
	"name" text NOT NULL,
	"hypothesis" text NOT NULL,
	"target" text NOT NULL,
	"method" text NOT NULL,
	"primary_metric" text NOT NULL,
	"guardrails_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"baseline_from" timestamp with time zone NOT NULL,
	"baseline_to" timestamp with time zone NOT NULL,
	"observation_from" timestamp with time zone NOT NULL,
	"observation_to" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_experiments_site_id_uq" UNIQUE("site_id","id"),
	CONSTRAINT "growth_experiments_method_ck" CHECK ("growth_experiments"."method" IN ('before_after', 'cohort', 'staged_rollout', 'ab')),
	CONSTRAINT "growth_experiments_metric_ck" CHECK ("growth_experiments"."primary_metric" IN (
      'activation_rate',
      'paid_conversion_rate',
      'retention_rate',
      'activated_subjects',
      'paid_subjects',
      'retained_revenue_cents'
    )),
	CONSTRAINT "growth_experiments_status_ck" CHECK ("growth_experiments"."status" IN ('draft', 'running', 'observing', 'completed', 'canceled')),
	CONSTRAINT "growth_experiments_baseline_window_ck" CHECK ("growth_experiments"."baseline_from" < "growth_experiments"."baseline_to"),
	CONSTRAINT "growth_experiments_observation_window_ck" CHECK ("growth_experiments"."observation_from" < "growth_experiments"."observation_to"),
	CONSTRAINT "growth_experiments_idempotency_pair_ck" CHECK (("growth_experiments"."idempotency_key" IS NULL) = ("growth_experiments"."idempotency_fingerprint" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "growth_readbacks" (
	"id" serial PRIMARY KEY NOT NULL,
	"readback_uid" text NOT NULL,
	"site_id" integer NOT NULL,
	"experiment_id" integer NOT NULL,
	"lifecycle_definition_id" integer NOT NULL,
	"idempotency_key" text,
	"idempotency_fingerprint" text,
	"measured_from" timestamp with time zone NOT NULL,
	"measured_to" timestamp with time zone NOT NULL,
	"snapshot_json" jsonb NOT NULL,
	"decision" text NOT NULL,
	"notes" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_readbacks_decision_ck" CHECK ("growth_readbacks"."decision" IN ('keep', 'iterate', 'revert', 'inconclusive')),
	CONSTRAINT "growth_readbacks_window_ck" CHECK ("growth_readbacks"."measured_from" < "growth_readbacks"."measured_to"),
	CONSTRAINT "growth_readbacks_idempotency_pair_ck" CHECK (("growth_readbacks"."idempotency_key" IS NULL) = ("growth_readbacks"."idempotency_fingerprint" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "growth_releases" (
	"id" serial PRIMARY KEY NOT NULL,
	"release_uid" text NOT NULL,
	"site_id" integer NOT NULL,
	"experiment_id" integer,
	"idempotency_key" text,
	"idempotency_fingerprint" text,
	"label" text NOT NULL,
	"version" text,
	"change_url" text,
	"metadata_json" jsonb,
	"deployed_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_releases_idempotency_pair_ck" CHECK (("growth_releases"."idempotency_key" IS NULL) = ("growth_releases"."idempotency_fingerprint" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "growth_signal_refreshes" (
	"site_id" integer PRIMARY KEY NOT NULL,
	"run_token" text NOT NULL,
	"status" text NOT NULL,
	"candidate_count" integer DEFAULT 0 NOT NULL,
	"opened_count" integer DEFAULT 0 NOT NULL,
	"resolved_count" integer DEFAULT 0 NOT NULL,
	"last_started_at" timestamp with time zone NOT NULL,
	"last_completed_at" timestamp with time zone,
	"last_error" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_signal_refreshes_status_ck" CHECK ("growth_signal_refreshes"."status" IN ('running', 'completed', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "growth_signals" (
	"id" serial PRIMARY KEY NOT NULL,
	"signal_uid" text NOT NULL,
	"site_id" integer NOT NULL,
	"type" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_key" text NOT NULL,
	"severity" text NOT NULL,
	"evidence_json" jsonb NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"detected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"acknowledged_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"resolution_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_signals_type_ck" CHECK ("growth_signals"."type" IN (
      'activated_not_paid',
      'usage_drop',
      'expansion_ready',
      'high_traffic_low_activation'
    )),
	CONSTRAINT "growth_signals_subject_type_ck" CHECK ("growth_signals"."subject_type" IN ('site', 'user', 'account')),
	CONSTRAINT "growth_signals_severity_ck" CHECK ("growth_signals"."severity" IN ('info', 'warning', 'critical')),
	CONSTRAINT "growth_signals_status_ck" CHECK ("growth_signals"."status" IN ('open', 'acknowledged', 'resolved'))
);
--> statement-breakpoint
CREATE TABLE "lifecycle_definitions" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"version" integer NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"idempotency_key" text,
	"idempotency_fingerprint" text,
	"config_json" jsonb NOT NULL,
	"activated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "lifecycle_definitions_site_id_uq" UNIQUE("site_id","id"),
	CONSTRAINT "lifecycle_definitions_status_ck" CHECK ("lifecycle_definitions"."status" IN ('active', 'retired')),
	CONSTRAINT "lifecycle_definitions_version_ck" CHECK ("lifecycle_definitions"."version" > 0),
	CONSTRAINT "lifecycle_definitions_idempotency_pair_ck" CHECK (("lifecycle_definitions"."idempotency_key" IS NULL) = ("lifecycle_definitions"."idempotency_fingerprint" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "product_account_members" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"account_id" integer NOT NULL,
	"user_id" integer NOT NULL,
	"role" text,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "product_accounts" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"external_id" text NOT NULL,
	"name" text,
	"plan" text,
	"traits" jsonb,
	"first_visitor_id" text,
	"first_session_id" text,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_accounts_site_id_uq" UNIQUE("site_id","id")
);
--> statement-breakpoint
CREATE TABLE "product_user_visitors" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"product_user_id" integer NOT NULL,
	"visitor_id" text NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "product_users" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"external_id" text NOT NULL,
	"email" text,
	"email_hash" text,
	"traits" jsonb,
	"first_visitor_id" text,
	"first_session_id" text,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "product_users_site_id_uq" UNIQUE("site_id","id")
);
--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "product_user_id" integer;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "product_account_id" integer;--> statement-breakpoint
ALTER TABLE "stripe_customers" ADD COLUMN "product_user_id" integer;--> statement-breakpoint
ALTER TABLE "stripe_customers" ADD COLUMN "product_account_id" integer;--> statement-breakpoint
ALTER TABLE "growth_experiments" ADD CONSTRAINT "growth_experiments_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_experiments" ADD CONSTRAINT "growth_experiments_site_lifecycle_fk" FOREIGN KEY ("site_id","lifecycle_definition_id") REFERENCES "public"."lifecycle_definitions"("site_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_readbacks" ADD CONSTRAINT "growth_readbacks_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_readbacks" ADD CONSTRAINT "growth_readbacks_site_experiment_fk" FOREIGN KEY ("site_id","experiment_id") REFERENCES "public"."growth_experiments"("site_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_readbacks" ADD CONSTRAINT "growth_readbacks_site_lifecycle_fk" FOREIGN KEY ("site_id","lifecycle_definition_id") REFERENCES "public"."lifecycle_definitions"("site_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_releases" ADD CONSTRAINT "growth_releases_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_releases" ADD CONSTRAINT "growth_releases_site_experiment_fk" FOREIGN KEY ("site_id","experiment_id") REFERENCES "public"."growth_experiments"("site_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_signal_refreshes" ADD CONSTRAINT "growth_signal_refreshes_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_signals" ADD CONSTRAINT "growth_signals_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lifecycle_definitions" ADD CONSTRAINT "lifecycle_definitions_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_account_members" ADD CONSTRAINT "product_account_members_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_account_members" ADD CONSTRAINT "product_account_members_site_account_fk" FOREIGN KEY ("site_id","account_id") REFERENCES "public"."product_accounts"("site_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_account_members" ADD CONSTRAINT "product_account_members_site_user_fk" FOREIGN KEY ("site_id","user_id") REFERENCES "public"."product_users"("site_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_accounts" ADD CONSTRAINT "product_accounts_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_user_visitors" ADD CONSTRAINT "product_user_visitors_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_user_visitors" ADD CONSTRAINT "product_user_visitors_site_user_fk" FOREIGN KEY ("site_id","product_user_id") REFERENCES "public"."product_users"("site_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_users" ADD CONSTRAINT "product_users_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "growth_experiments_uid_uq" ON "growth_experiments" USING btree ("experiment_uid");--> statement-breakpoint
CREATE INDEX "growth_experiments_site_status" ON "growth_experiments" USING btree ("site_id","status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "growth_experiments_site_idempotency_uq" ON "growth_experiments" USING btree ("site_id","idempotency_key") WHERE "growth_experiments"."idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "growth_readbacks_uid_uq" ON "growth_readbacks" USING btree ("readback_uid");--> statement-breakpoint
CREATE INDEX "growth_readbacks_experiment_created" ON "growth_readbacks" USING btree ("experiment_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "growth_readbacks_site_idempotency_uq" ON "growth_readbacks" USING btree ("site_id","idempotency_key") WHERE "growth_readbacks"."idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "growth_releases_uid_uq" ON "growth_releases" USING btree ("release_uid");--> statement-breakpoint
CREATE INDEX "growth_releases_site_deployed" ON "growth_releases" USING btree ("site_id","deployed_at");--> statement-breakpoint
CREATE INDEX "growth_releases_experiment" ON "growth_releases" USING btree ("experiment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "growth_releases_site_idempotency_uq" ON "growth_releases" USING btree ("site_id","idempotency_key") WHERE "growth_releases"."idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "growth_signals_uid_uq" ON "growth_signals" USING btree ("signal_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "growth_signals_active_subject_uq" ON "growth_signals" USING btree ("site_id","type","subject_type","subject_key") WHERE "growth_signals"."status" IN ('open', 'acknowledged');--> statement-breakpoint
CREATE INDEX "growth_signals_site_status_seen" ON "growth_signals" USING btree ("site_id","status","last_seen_at");--> statement-breakpoint
CREATE UNIQUE INDEX "lifecycle_definitions_site_version_uq" ON "lifecycle_definitions" USING btree ("site_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "lifecycle_definitions_one_active_uq" ON "lifecycle_definitions" USING btree ("site_id") WHERE "lifecycle_definitions"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "lifecycle_definitions_site_idempotency_uq" ON "lifecycle_definitions" USING btree ("site_id","idempotency_key") WHERE "lifecycle_definitions"."idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "product_account_members_site_account_user_uq" ON "product_account_members" USING btree ("site_id","account_id","user_id");--> statement-breakpoint
CREATE INDEX "product_account_members_site_user" ON "product_account_members" USING btree ("site_id","user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "product_accounts_site_external_uq" ON "product_accounts" USING btree ("site_id","external_id");--> statement-breakpoint
CREATE INDEX "product_accounts_site_plan" ON "product_accounts" USING btree ("site_id","plan");--> statement-breakpoint
CREATE INDEX "product_accounts_site_last_seen" ON "product_accounts" USING btree ("site_id","last_seen_at");--> statement-breakpoint
CREATE UNIQUE INDEX "product_user_visitors_site_user_visitor_uq" ON "product_user_visitors" USING btree ("site_id","product_user_id","visitor_id");--> statement-breakpoint
CREATE INDEX "product_user_visitors_site_visitor" ON "product_user_visitors" USING btree ("site_id","visitor_id","last_seen_at");--> statement-breakpoint
CREATE UNIQUE INDEX "product_users_site_external_uq" ON "product_users" USING btree ("site_id","external_id");--> statement-breakpoint
CREATE INDEX "product_users_site_email_hash" ON "product_users" USING btree ("site_id","email_hash");--> statement-breakpoint
CREATE INDEX "product_users_site_last_seen" ON "product_users" USING btree ("site_id","last_seen_at");--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_site_product_user_fk" FOREIGN KEY ("site_id","product_user_id") REFERENCES "public"."product_users"("site_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "events" ADD CONSTRAINT "events_site_product_account_fk" FOREIGN KEY ("site_id","product_account_id") REFERENCES "public"."product_accounts"("site_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_customers" ADD CONSTRAINT "stripe_customers_site_product_user_fk" FOREIGN KEY ("site_id","product_user_id") REFERENCES "public"."product_users"("site_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_customers" ADD CONSTRAINT "stripe_customers_site_product_account_fk" FOREIGN KEY ("site_id","product_account_id") REFERENCES "public"."product_accounts"("site_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_events_site_product_user" ON "events" USING btree ("site_id","product_user_id","timestamp");--> statement-breakpoint
CREATE INDEX "idx_events_site_product_account" ON "events" USING btree ("site_id","product_account_id","timestamp");--> statement-breakpoint
CREATE INDEX "idx_customers_site_product_user" ON "stripe_customers" USING btree ("site_id","product_user_id");--> statement-breakpoint
CREATE INDEX "idx_customers_site_product_account" ON "stripe_customers" USING btree ("site_id","product_account_id");
