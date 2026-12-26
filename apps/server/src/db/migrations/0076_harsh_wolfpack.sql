CREATE TABLE "spend_daily_rollups" (
	"id" serial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"provider" text NOT NULL,
	"usage_day" date NOT NULL,
	"spent_usd" real DEFAULT 0 NOT NULL,
	"paid_calls" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "spend_daily_rollups_key_uq" UNIQUE("org_id","site_id","provider","usage_day"),
	CONSTRAINT "spend_daily_rollups_spent_ck" CHECK ("spend_daily_rollups"."spent_usd" >= 0),
	CONSTRAINT "spend_daily_rollups_calls_ck" CHECK ("spend_daily_rollups"."paid_calls" >= 0)
);
--> statement-breakpoint
CREATE TABLE "spend_reservations" (
	"id" serial PRIMARY KEY NOT NULL,
	"reservation_uid" text DEFAULT 'spr_' || replace(gen_random_uuid()::text, '-', '') NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"run_id" integer NOT NULL,
	"scope_key" text NOT NULL,
	"provider" text NOT NULL,
	"action" text NOT NULL,
	"reserved_usd" real NOT NULL,
	"actual_usd" real,
	"status" text DEFAULT 'reserved' NOT NULL,
	"usage_day" date NOT NULL,
	"request_digest" text,
	"lease_token_hash" text,
	"intent_json" jsonb,
	"policy_decision_json" jsonb,
	"release_reason" text,
	"expires_at" timestamp with time zone NOT NULL,
	"settled_at" timestamp with time zone,
	"released_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "spend_reservations_provider_ck" CHECK ("spend_reservations"."provider" IN ('model', 'dataforseo', 'anysearch')),
	CONSTRAINT "spend_reservations_status_ck" CHECK ("spend_reservations"."status" IN ('reserved', 'settled', 'released')),
	CONSTRAINT "spend_reservations_reserved_usd_ck" CHECK ("spend_reservations"."reserved_usd" >= 0),
	CONSTRAINT "spend_reservations_actual_usd_ck" CHECK ("spend_reservations"."actual_usd" IS NULL OR "spend_reservations"."actual_usd" >= 0),
	CONSTRAINT "spend_reservations_settle_ck" CHECK (("spend_reservations"."status" = 'settled') = ("spend_reservations"."actual_usd" IS NOT NULL AND "spend_reservations"."settled_at" IS NOT NULL)),
	CONSTRAINT "spend_reservations_release_ck" CHECK (("spend_reservations"."status" = 'released') = ("spend_reservations"."released_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "spend_daily_rollups" ADD CONSTRAINT "spend_daily_rollups_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spend_daily_rollups" ADD CONSTRAINT "spend_daily_rollups_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spend_reservations" ADD CONSTRAINT "spend_reservations_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spend_reservations" ADD CONSTRAINT "spend_reservations_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spend_reservations" ADD CONSTRAINT "spend_reservations_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "spend_reservations_uid_uq" ON "spend_reservations" USING btree ("reservation_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "spend_reservations_scope_key_active_uq" ON "spend_reservations" USING btree ("scope_key") WHERE "spend_reservations"."status" IN ('reserved', 'settled');--> statement-breakpoint
CREATE INDEX "idx_spend_reservations_run" ON "spend_reservations" USING btree ("run_id","provider","status");--> statement-breakpoint
CREATE INDEX "idx_spend_reservations_day" ON "spend_reservations" USING btree ("org_id","site_id","provider","usage_day","status");--> statement-breakpoint
CREATE INDEX "idx_spend_reservations_expiry" ON "spend_reservations" USING btree ("status","expires_at");