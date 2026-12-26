ALTER TABLE "ops_issues" DROP CONSTRAINT IF EXISTS "ops_issues_kind_ck";--> statement-breakpoint
ALTER TABLE "site_authority_placements" DROP CONSTRAINT IF EXISTS "site_authority_placements_status_chk";--> statement-breakpoint
ALTER TABLE "directories" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "directories" ADD COLUMN "default_cost_cents" integer;--> statement-breakpoint
ALTER TABLE "directories" ADD COLUMN "badge_required" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "directories" ADD COLUMN "expected_link_rel" text;--> statement-breakpoint
ALTER TABLE "directories" ADD COLUMN "dr_estimate" integer;--> statement-breakpoint
ALTER TABLE "site_authority_placements" ADD COLUMN "cost_cents" integer;--> statement-breakpoint
ALTER TABLE "site_authority_placements" ADD COLUMN "badge_required" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "site_authority_placements" ADD COLUMN "follow_up_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "site_authority_placements" ADD COLUMN "owner_channel" text;--> statement-breakpoint
ALTER TABLE "site_authority_placements" ADD COLUMN "inbox_thread_id" integer;--> statement-breakpoint
ALTER TABLE "site_authority_placements" ADD COLUMN "last_verify_status" text;--> statement-breakpoint
ALTER TABLE "site_authority_placements" ADD COLUMN "last_verify_http_code" integer;--> statement-breakpoint
ALTER TABLE "site_authority_placements" ADD COLUMN "consecutive_verify_misses" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "site_authority_placements" ADD COLUMN "live_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "site_authority_placements" ADD CONSTRAINT "site_authority_placements_inbox_thread_id_inbox_threads_id_fk" FOREIGN KEY ("inbox_thread_id") REFERENCES "public"."inbox_threads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "site_authority_placements_inbox_thread_idx" ON "site_authority_placements" USING btree ("inbox_thread_id");--> statement-breakpoint
ALTER TABLE "ops_issues" ADD CONSTRAINT "ops_issues_kind_ck" CHECK ("ops_issues"."kind" IN ('revenue_anomaly', 'gsc_drop', 'url_probe', 'fact_sheet_stale', 'integration_health', 'support_pattern', 'authority_broken_backlink', 'authority_placement_regression', 'yandex_site_problem', 'manual'));--> statement-breakpoint
ALTER TABLE "site_authority_placements" ADD CONSTRAINT "site_authority_placements_status_chk" CHECK ("site_authority_placements"."status" IN ('planned', 'submitted', 'needs_verification', 'live', 'lost', 'rejected'));--> statement-breakpoint
UPDATE "site_authority_placements" SET "live_at" = COALESCE("verified_at", "submitted_at", "created_at") WHERE "status" = 'live' AND "live_at" IS NULL;--> statement-breakpoint
INSERT INTO "site_authority_placements" (
  "org_id",
  "site_id",
  "placement_key",
  "kind",
  "source_domain",
  "title",
  "listing_url",
  "target_urls",
  "status",
  "link_rel",
  "directory_id",
  "utm_campaign_id",
  "badge_required",
  "notes",
  "submitted_at",
  "live_at",
  "created_at",
  "updated_at"
)
SELECT
  s."org_id",
  sds."site_id",
  'directory:' || regexp_replace(lower(regexp_replace(d."homepage_url", '^https?://(www\.)?', '')), '/.*$', ''),
  CASE WHEN d."kind" IN ('registry', 'article', 'directory') THEN d."kind" ELSE 'directory' END,
  regexp_replace(lower(regexp_replace(d."homepage_url", '^https?://(www\.)?', '')), '/.*$', ''),
  d."name",
  sds."listing_url",
  jsonb_build_array('https://' || s."domain"),
  CASE
    WHEN sds."status" IN ('submitted', 'live', 'rejected') THEN sds."status"
    ELSE 'submitted'
  END,
  'unknown',
  sds."directory_id",
  sds."utm_campaign_id",
  COALESCE(d."badge_required", false),
  sds."notes",
  COALESCE(sds."submitted_at", sds."created_at", now()),
  CASE WHEN sds."status" = 'live' THEN COALESCE(sds."updated_at", sds."submitted_at", sds."created_at", now()) ELSE NULL END,
  COALESCE(sds."created_at", now()),
  COALESCE(sds."updated_at", now())
FROM "site_directory_submissions" sds
INNER JOIN "sites" s ON s."id" = sds."site_id" AND s."org_id" IS NOT NULL
INNER JOIN "directories" d ON d."id" = sds."directory_id"
WHERE sds."status" IN ('submitted', 'live', 'rejected')
  AND NOT EXISTS (
    SELECT 1 FROM "site_authority_placements" sap
    WHERE sap."site_id" = sds."site_id"
      AND sap."directory_id" = sds."directory_id"
  )
ON CONFLICT ("site_id", "placement_key") DO NOTHING;