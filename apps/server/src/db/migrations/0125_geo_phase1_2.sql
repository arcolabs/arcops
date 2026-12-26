CREATE TABLE IF NOT EXISTS "site_geo_readiness_checks" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"checked_date" text NOT NULL,
	"summary_status" text NOT NULL,
	"robots_status" integer,
	"robots_allows_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"waf_mismatch_bots_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"crawler_probes_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"llms_txt_status" integer,
	"llms_txt_url" text,
	"llms_txt_bytes" integer,
	"llms_txt_valid" boolean DEFAULT false NOT NULL,
	"llms_txt_issue" text,
	"static_html_ok" boolean DEFAULT false NOT NULL,
	"date_metadata_ok" boolean DEFAULT false NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "site_geo_readiness_checks_summary_chk" CHECK ("summary_status" IN ('ok', 'warning', 'critical'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "site_ai_crawler_daily" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"date" text NOT NULL,
	"bot_name" text NOT NULL,
	"bot_purpose" text NOT NULL,
	"verification" text DEFAULT 'ua_only' NOT NULL,
	"source" text NOT NULL,
	"path_prefix" text DEFAULT '/' NOT NULL,
	"requests" integer DEFAULT 0 NOT NULL,
	"status_2xx" integer DEFAULT 0 NOT NULL,
	"status_3xx" integer DEFAULT 0 NOT NULL,
	"status_4xx" integer DEFAULT 0 NOT NULL,
	"status_5xx" integer DEFAULT 0 NOT NULL,
	"bytes_served" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "site_ai_crawler_daily_purpose_chk" CHECK ("bot_purpose" IN ('ai_search', 'user_fetch', 'training', 'other_ai')),
	CONSTRAINT "site_ai_crawler_daily_verification_chk" CHECK ("verification" IN ('ua_only', 'official_ip', 'edge_verified')),
	CONSTRAINT "site_ai_crawler_daily_source_chk" CHECK ("source" IN ('cf_graphql', 'edge_ingest'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "site_geo_prompts" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"prompt_text" text NOT NULL,
	"normalized_hash" text NOT NULL,
	"cluster_slug" text DEFAULT 'general' NOT NULL,
	"funnel_stage" text DEFAULT 'bofu' NOT NULL,
	"tier" text DEFAULT 'core' NOT NULL,
	"country" text DEFAULT 'US' NOT NULL,
	"language" text DEFAULT 'en' NOT NULL,
	"cadence" text DEFAULT 'weekly' NOT NULL,
	"engines_json" jsonb DEFAULT '["chatgpt_search","perplexity_sonar","deepseek_search"]'::jsonb NOT NULL,
	"brand_aliases_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"competitor_domains_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"last_run_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "site_geo_prompts_stage_chk" CHECK ("funnel_stage" IN ('tofu', 'mofu', 'bofu')),
	CONSTRAINT "site_geo_prompts_tier_chk" CHECK ("tier" IN ('core', 'cluster')),
	CONSTRAINT "site_geo_prompts_cadence_chk" CHECK ("cadence" IN ('3x_week', 'weekly', 'manual'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "site_geo_prompt_runs" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"prompt_id" integer NOT NULL,
	"engine" text NOT NULL,
	"run_date" text NOT NULL,
	"status" text DEFAULT 'ok' NOT NULL,
	"brand_mentioned" boolean DEFAULT false NOT NULL,
	"brand_position" integer,
	"own_domain_cited" boolean DEFAULT false NOT NULL,
	"competitors_mentioned_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"cited_urls_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"fanout_queries_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"response_excerpt" text,
	"raw_cost_micros" integer DEFAULT 0 NOT NULL,
	"tool_usage_uid" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "site_geo_prompt_runs_status_chk" CHECK ("status" IN ('ok', 'error', 'timeout', 'skipped'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "site_geo_citation_gaps" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"url_key" text NOT NULL,
	"cited_url" text NOT NULL,
	"source_domain" text NOT NULL,
	"url_class" text DEFAULT 'other' NOT NULL,
	"action_hint" text DEFAULT 'editorial_outreach' NOT NULL,
	"citations_30d" integer DEFAULT 0 NOT NULL,
	"engines_count" integer DEFAULT 0 NOT NULL,
	"prompt_ids_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"competitors_present_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"brand_present_in_answer" boolean DEFAULT false NOT NULL,
	"ds_authority" integer,
	"priority_score" double precision DEFAULT 0 NOT NULL,
	"linked_placement_id" integer,
	"status" text DEFAULT 'open' NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "site_geo_citation_gaps_status_chk" CHECK ("status" IN ('open', 'promoted', 'dismissed', 'resolved')),
	CONSTRAINT "site_geo_citation_gaps_url_class_chk" CHECK ("url_class" IN ('directory', 'community', 'developer_registry', 'video', 'comparison_editorial', 'other'))
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "site_geo_readiness_checks" ADD CONSTRAINT "site_geo_readiness_checks_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "site_geo_readiness_checks" ADD CONSTRAINT "site_geo_readiness_checks_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "site_ai_crawler_daily" ADD CONSTRAINT "site_ai_crawler_daily_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "site_ai_crawler_daily" ADD CONSTRAINT "site_ai_crawler_daily_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "site_geo_prompts" ADD CONSTRAINT "site_geo_prompts_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "site_geo_prompts" ADD CONSTRAINT "site_geo_prompts_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "site_geo_prompt_runs" ADD CONSTRAINT "site_geo_prompt_runs_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "site_geo_prompt_runs" ADD CONSTRAINT "site_geo_prompt_runs_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "site_geo_prompt_runs" ADD CONSTRAINT "site_geo_prompt_runs_prompt_id_site_geo_prompts_id_fk" FOREIGN KEY ("prompt_id") REFERENCES "public"."site_geo_prompts"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "site_geo_citation_gaps" ADD CONSTRAINT "site_geo_citation_gaps_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "site_geo_citation_gaps" ADD CONSTRAINT "site_geo_citation_gaps_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "site_geo_citation_gaps" ADD CONSTRAINT "site_geo_citation_gaps_linked_placement_id_site_authority_placements_id_fk" FOREIGN KEY ("linked_placement_id") REFERENCES "public"."site_authority_placements"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "site_geo_readiness_checks_site_date_uq" ON "site_geo_readiness_checks" USING btree ("site_id","checked_date");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "site_geo_readiness_checks_org_site_date_idx" ON "site_geo_readiness_checks" USING btree ("org_id","site_id","checked_date");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "site_ai_crawler_daily_key_uq" ON "site_ai_crawler_daily" USING btree ("site_id","date","bot_name","verification","source","path_prefix");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "site_ai_crawler_daily_org_site_date_idx" ON "site_ai_crawler_daily" USING btree ("org_id","site_id","date");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "site_geo_prompts_site_hash_uq" ON "site_geo_prompts" USING btree ("site_id","normalized_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "site_geo_prompts_org_site_active_idx" ON "site_geo_prompts" USING btree ("org_id","site_id","is_active");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "site_geo_prompt_runs_lookup_idx" ON "site_geo_prompt_runs" USING btree ("org_id","site_id","prompt_id","engine","run_date");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "site_geo_prompt_runs_org_site_date_idx" ON "site_geo_prompt_runs" USING btree ("org_id","site_id","run_date");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "site_geo_citation_gaps_site_url_uq" ON "site_geo_citation_gaps" USING btree ("site_id","url_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "site_geo_citation_gaps_org_site_status_idx" ON "site_geo_citation_gaps" USING btree ("org_id","site_id","status","priority_score");
