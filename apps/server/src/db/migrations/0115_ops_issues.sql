CREATE TABLE IF NOT EXISTS "ops_issues" (
	"id" serial PRIMARY KEY NOT NULL,
	"issue_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"kind" text NOT NULL,
	"severity" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"fingerprint" text NOT NULL,
	"title" text NOT NULL,
	"summary" text NOT NULL,
	"evidence_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"verification_mode" text DEFAULT 'manual' NOT NULL,
	"verification_result_json" jsonb,
	"claimed_by_type" text,
	"claimed_by_label" text,
	"claimed_at" timestamp with time zone,
	"pr_url" text,
	"resolution_note" text,
	"verifying_since" timestamp with time zone,
	"verify_after" timestamp with time zone,
	"snoozed_until" timestamp with time zone,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ops_issues_issue_uid_unique" UNIQUE("issue_uid"),
	CONSTRAINT "ops_issues_kind_ck" CHECK ("ops_issues"."kind" IN ('revenue_anomaly', 'gsc_drop', 'url_probe', 'fact_sheet_stale', 'integration_health', 'support_pattern', 'manual')),
	CONSTRAINT "ops_issues_severity_ck" CHECK ("ops_issues"."severity" IN ('critical', 'warning', 'info')),
	CONSTRAINT "ops_issues_status_ck" CHECK ("ops_issues"."status" IN ('open', 'in_progress', 'verifying', 'resolved', 'dismissed')),
	CONSTRAINT "ops_issues_verification_mode_ck" CHECK ("ops_issues"."verification_mode" IN ('instant_probe', 'metric_window_7d', 'manual')),
	CONSTRAINT "ops_issues_claimed_by_type_ck" CHECK ("ops_issues"."claimed_by_type" IS NULL OR "ops_issues"."claimed_by_type" IN ('human', 'agent_cli', 'agent_runtime'))
);
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'ops_issues_org_id_organization_id_fk'
      AND conrelid = 'ops_issues'::regclass
  ) THEN
    ALTER TABLE "ops_issues"
      ADD CONSTRAINT "ops_issues_org_id_organization_id_fk"
      FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id")
      ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'ops_issues_site_id_sites_id_fk'
      AND conrelid = 'ops_issues'::regclass
  ) THEN
    ALTER TABLE "ops_issues"
      ADD CONSTRAINT "ops_issues_site_id_sites_id_fk"
      FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id")
      ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'ops_issues_org_site_fk'
      AND conrelid = 'ops_issues'::regclass
  ) THEN
    ALTER TABLE "ops_issues"
      ADD CONSTRAINT "ops_issues_org_site_fk"
      FOREIGN KEY ("org_id", "site_id") REFERENCES "public"."sites"("org_id", "id")
      ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_ops_issues_active_site_fp" ON "ops_issues" USING btree ("site_id","fingerprint") WHERE "ops_issues"."status" IN ('open', 'in_progress', 'verifying');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_ops_issues_org_status_seen" ON "ops_issues" USING btree ("org_id","status","last_seen_at" DESC NULLS LAST);
