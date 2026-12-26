CREATE TABLE "seo_onboarding_drafts" (
	"site_id" integer PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"step" text DEFAULT 'market' NOT NULL,
	"country_code" text,
	"location_name" text,
	"language_code" text,
	"language_name" text,
	"discovery_status" text DEFAULT 'idle' NOT NULL,
	"context_json" jsonb,
	"public_evidence_json" jsonb,
	"provider_cost_usd" numeric(10, 6),
	"error_code" text,
	"discovery_started_at" timestamp with time zone,
	"context_captured_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "seo_onboarding_drafts_step_ck" CHECK ("seo_onboarding_drafts"."step" IN ('market', 'context', 'complete')),
	CONSTRAINT "seo_onboarding_drafts_discovery_ck" CHECK (
    "seo_onboarding_drafts"."discovery_status" IN ('idle', 'discovering', 'ready', 'failed')
  ),
	CONSTRAINT "seo_onboarding_drafts_market_ck" CHECK ((
    "seo_onboarding_drafts"."country_code" IS NULL AND "seo_onboarding_drafts"."location_name" IS NULL
    AND "seo_onboarding_drafts"."language_code" IS NULL AND "seo_onboarding_drafts"."language_name" IS NULL
  ) OR (
    "seo_onboarding_drafts"."country_code" IS NOT NULL AND "seo_onboarding_drafts"."location_name" IS NOT NULL
    AND "seo_onboarding_drafts"."language_code" IS NOT NULL AND "seo_onboarding_drafts"."language_name" IS NOT NULL
  )),
	CONSTRAINT "seo_onboarding_drafts_context_json_ck" CHECK (
    "seo_onboarding_drafts"."context_json" IS NULL OR jsonb_typeof("seo_onboarding_drafts"."context_json") = 'object'
  ),
	CONSTRAINT "seo_onboarding_drafts_evidence_json_ck" CHECK (
    "seo_onboarding_drafts"."public_evidence_json" IS NULL OR jsonb_typeof("seo_onboarding_drafts"."public_evidence_json") = 'object'
  ),
	CONSTRAINT "seo_onboarding_drafts_complete_ck" CHECK (
    "seo_onboarding_drafts"."step" <> 'complete' OR (
      "seo_onboarding_drafts"."discovery_status" = 'ready'
      AND "seo_onboarding_drafts"."context_json" IS NOT NULL
      AND "seo_onboarding_drafts"."public_evidence_json" IS NOT NULL
      AND "seo_onboarding_drafts"."completed_at" IS NOT NULL
    )
  )
);
--> statement-breakpoint
ALTER TABLE "seo_onboarding_drafts" ADD CONSTRAINT "seo_onboarding_drafts_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE cascade;