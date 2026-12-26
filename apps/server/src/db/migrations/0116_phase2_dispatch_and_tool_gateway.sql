CREATE TABLE IF NOT EXISTS "tool_cache_entries" (
	"id" serial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"cache_key" text NOT NULL,
	"tool_name" text NOT NULL,
	"payload_json" jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "tool_usage_ledger" (
	"id" serial PRIMARY KEY NOT NULL,
	"usage_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer,
	"actor_type" text NOT NULL,
	"tool_name" text NOT NULL,
	"provider" text NOT NULL,
	"billing_mode" text NOT NULL,
	"cache_hit" boolean DEFAULT false NOT NULL,
	"raw_cost_micros" integer DEFAULT 0 NOT NULL,
	"billed_cents" integer DEFAULT 0 NOT NULL,
	"status" text NOT NULL,
	"request_meta_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "tool_usage_ledger_usage_uid_unique" UNIQUE("usage_uid"),
	CONSTRAINT "tool_usage_ledger_actor_type_ck" CHECK ("tool_usage_ledger"."actor_type" IN ('human', 'api_token', 'system')),
	CONSTRAINT "tool_usage_ledger_billing_mode_ck" CHECK ("tool_usage_ledger"."billing_mode" IN ('byok', 'complimentary', 'included_quota', 'credit_charged', 'cache_hit')),
	CONSTRAINT "tool_usage_ledger_status_ck" CHECK ("tool_usage_ledger"."status" IN ('reserved', 'succeeded', 'failed', 'refunded'))
);
--> statement-breakpoint
ALTER TABLE "agent_jobs" DROP CONSTRAINT IF EXISTS "agent_jobs_kind_ck";--> statement-breakpoint
ALTER TABLE "ops_issues" DROP CONSTRAINT IF EXISTS "ops_issues_kind_ck";--> statement-breakpoint
ALTER TABLE "agent_jobs" ALTER COLUMN "thread_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_jobs" ADD COLUMN IF NOT EXISTS "issue_id" integer;--> statement-breakpoint
ALTER TABLE "agent_jobs" ADD COLUMN IF NOT EXISTS "dispatched_by_user_id" text;--> statement-breakpoint
ALTER TABLE "agent_jobs" ADD COLUMN IF NOT EXISTS "target_runtime_id" integer;--> statement-breakpoint
ALTER TABLE "agent_jobs" ADD COLUMN IF NOT EXISTS "result_pr_url" text;--> statement-breakpoint
ALTER TABLE "agent_jobs" ADD COLUMN IF NOT EXISTS "result_summary" text;--> statement-breakpoint
ALTER TABLE "agent_jobs" ADD COLUMN IF NOT EXISTS "lease_max_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_runtimes" ADD COLUMN IF NOT EXISTS "site_id" integer;--> statement-breakpoint
ALTER TABLE "agent_runtimes" ADD COLUMN IF NOT EXISTS "ownership_scope" text DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runtimes" ADD COLUMN IF NOT EXISTS "bound_domains_json" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runtimes" ADD COLUMN IF NOT EXISTS "driver" text;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'agent_runtimes_site_id_sites_id_fk'
      AND conrelid = 'agent_runtimes'::regclass
  ) THEN
    ALTER TABLE "agent_runtimes"
      ADD CONSTRAINT "agent_runtimes_site_id_sites_id_fk"
      FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id")
      ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tool_cache_entries_org_id_organization_id_fk'
      AND conrelid = 'tool_cache_entries'::regclass
  ) THEN
    ALTER TABLE "tool_cache_entries"
      ADD CONSTRAINT "tool_cache_entries_org_id_organization_id_fk"
      FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id")
      ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tool_usage_ledger_org_id_organization_id_fk'
      AND conrelid = 'tool_usage_ledger'::regclass
  ) THEN
    ALTER TABLE "tool_usage_ledger"
      ADD CONSTRAINT "tool_usage_ledger_org_id_organization_id_fk"
      FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id")
      ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tool_usage_ledger_site_id_sites_id_fk'
      AND conrelid = 'tool_usage_ledger'::regclass
  ) THEN
    ALTER TABLE "tool_usage_ledger"
      ADD CONSTRAINT "tool_usage_ledger_site_id_sites_id_fk"
      FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id")
      ON DELETE set null ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "tool_cache_entries_org_key_uq" ON "tool_cache_entries" USING btree ("org_id","cache_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_tool_cache_entries_expires_at" ON "tool_cache_entries" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_tool_usage_ledger_org_created" ON "tool_usage_ledger" USING btree ("org_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_tool_usage_ledger_org_tool_created" ON "tool_usage_ledger" USING btree ("org_id","tool_name","created_at" DESC NULLS LAST);--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'agent_jobs_issue_id_ops_issues_id_fk'
      AND conrelid = 'agent_jobs'::regclass
  ) THEN
    ALTER TABLE "agent_jobs"
      ADD CONSTRAINT "agent_jobs_issue_id_ops_issues_id_fk"
      FOREIGN KEY ("issue_id") REFERENCES "public"."ops_issues"("id")
      ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'agent_jobs_target_runtime_id_agent_runtimes_id_fk'
      AND conrelid = 'agent_jobs'::regclass
  ) THEN
    ALTER TABLE "agent_jobs"
      ADD CONSTRAINT "agent_jobs_target_runtime_id_agent_runtimes_id_fk"
      FOREIGN KEY ("target_runtime_id") REFERENCES "public"."agent_runtimes"("id")
      ON DELETE set null ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_jobs_issue_created" ON "agent_jobs" USING btree ("site_id","issue_id","created_at" DESC NULLS LAST) WHERE "agent_jobs"."issue_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_jobs" DROP CONSTRAINT IF EXISTS "agent_jobs_target_ck";--> statement-breakpoint
ALTER TABLE "agent_jobs" ADD CONSTRAINT "agent_jobs_target_ck" CHECK (("agent_jobs"."kind" = 'draft_reply' AND "agent_jobs"."thread_id" IS NOT NULL) OR ("agent_jobs"."kind" = 'fix_issue' AND "agent_jobs"."issue_id" IS NOT NULL AND "agent_jobs"."dispatched_by_user_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "agent_jobs" ADD CONSTRAINT "agent_jobs_kind_ck" CHECK ("agent_jobs"."kind" IN ('draft_reply', 'fix_issue'));--> statement-breakpoint
ALTER TABLE "agent_runtimes" DROP CONSTRAINT IF EXISTS "agent_runtimes_driver_ck";--> statement-breakpoint
ALTER TABLE "agent_runtimes" ADD CONSTRAINT "agent_runtimes_driver_ck" CHECK ("agent_runtimes"."driver" IS NULL OR "agent_runtimes"."driver" IN ('claude','codex','opencode','auto'));--> statement-breakpoint
ALTER TABLE "agent_runtimes" DROP CONSTRAINT IF EXISTS "agent_runtimes_ownership_scope_ck";--> statement-breakpoint
ALTER TABLE "agent_runtimes" ADD CONSTRAINT "agent_runtimes_ownership_scope_ck" CHECK ("agent_runtimes"."ownership_scope" IN ('legacy','org','site'));--> statement-breakpoint
ALTER TABLE "ops_issues" ADD CONSTRAINT "ops_issues_kind_ck" CHECK ("ops_issues"."kind" IN ('revenue_anomaly', 'gsc_drop', 'url_probe', 'fact_sheet_stale', 'integration_health', 'support_pattern', 'authority_broken_backlink', 'manual'));
