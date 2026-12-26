CREATE TABLE "seo_calendar_items" (
	"id" serial PRIMARY KEY NOT NULL,
	"item_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"plan_id" integer NOT NULL,
	"position" integer NOT NULL,
	"scheduled_for" date NOT NULL,
	"action_family" text NOT NULL,
	"title" text NOT NULL,
	"target_page_url" text NOT NULL,
	"primary_keyword" text NOT NULL,
	"why_now" text NOT NULL,
	"expected_outcome" text NOT NULL,
	"evidence_refs_json" jsonb NOT NULL,
	"work_card_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "seo_calendar_items_plan_position_uq" UNIQUE("plan_id","position"),
	CONSTRAINT "seo_calendar_items_plan_date_uq" UNIQUE("plan_id","scheduled_for"),
	CONSTRAINT "seo_calendar_items_uid_ck" CHECK ("seo_calendar_items"."item_uid" ~ '^sci_[a-f0-9]{32}$'),
	CONSTRAINT "seo_calendar_items_position_ck" CHECK ("seo_calendar_items"."position" BETWEEN 1 AND 7),
	CONSTRAINT "seo_calendar_items_action_family_ck" CHECK ("seo_calendar_items"."action_family" IN (
    'existing_page', 'new_page', 'technical_seo', 'internal_link'
  )),
	CONSTRAINT "seo_calendar_items_title_ck" CHECK (char_length("seo_calendar_items"."title") BETWEEN 1 AND 500),
	CONSTRAINT "seo_calendar_items_target_ck" CHECK (char_length("seo_calendar_items"."target_page_url") BETWEEN 1 AND 20000),
	CONSTRAINT "seo_calendar_items_keyword_ck" CHECK (char_length("seo_calendar_items"."primary_keyword") BETWEEN 1 AND 10000),
	CONSTRAINT "seo_calendar_items_why_ck" CHECK (char_length("seo_calendar_items"."why_now") BETWEEN 1 AND 5000),
	CONSTRAINT "seo_calendar_items_outcome_ck" CHECK (char_length("seo_calendar_items"."expected_outcome") BETWEEN 1 AND 5000),
	CONSTRAINT "seo_calendar_items_evidence_ck" CHECK (
    jsonb_typeof("seo_calendar_items"."evidence_refs_json") = 'array'
    AND jsonb_array_length("seo_calendar_items"."evidence_refs_json") BETWEEN 1 AND 20
  )
);
--> statement-breakpoint
CREATE TABLE "seo_calendar_plans" (
	"id" serial PRIMARY KEY NOT NULL,
	"plan_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"generated_by_run_id" integer NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"summary" text NOT NULL,
	"business_context_json" jsonb NOT NULL,
	"generated_at" timestamp with time zone NOT NULL,
	"superseded_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "seo_calendar_plans_org_site_id_uq" UNIQUE("org_id","site_id","id"),
	CONSTRAINT "seo_calendar_plans_uid_ck" CHECK ("seo_calendar_plans"."plan_uid" ~ '^scp_[a-f0-9]{32}$'),
	CONSTRAINT "seo_calendar_plans_status_ck" CHECK ("seo_calendar_plans"."status" IN ('active', 'superseded')),
	CONSTRAINT "seo_calendar_plans_summary_ck" CHECK (char_length("seo_calendar_plans"."summary") BETWEEN 1 AND 10000),
	CONSTRAINT "seo_calendar_plans_superseded_ck" CHECK ((
    "seo_calendar_plans"."status" = 'active' AND "seo_calendar_plans"."superseded_at" IS NULL
  ) OR (
    "seo_calendar_plans"."status" = 'superseded'
    AND "seo_calendar_plans"."superseded_at" IS NOT NULL
    AND "seo_calendar_plans"."superseded_at" >= "seo_calendar_plans"."generated_at"
  ))
);
--> statement-breakpoint
ALTER TABLE "agent_evidence_ledger" DROP CONSTRAINT "agent_evidence_ledger_kind_ck";--> statement-breakpoint
ALTER TABLE "seo_calendar_items" ADD CONSTRAINT "seo_calendar_items_plan_fk" FOREIGN KEY ("org_id","site_id","plan_id") REFERENCES "public"."seo_calendar_plans"("org_id","site_id","id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "seo_calendar_items" ADD CONSTRAINT "seo_calendar_items_work_fk" FOREIGN KEY ("site_id","work_card_id") REFERENCES "public"."growth_work_cards"("site_id","id") ON DELETE restrict ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "seo_calendar_plans" ADD CONSTRAINT "seo_calendar_plans_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "seo_calendar_plans" ADD CONSTRAINT "seo_calendar_plans_run_fk" FOREIGN KEY ("org_id","site_id","generated_by_run_id") REFERENCES "public"."agent_runs"("org_id","site_id","id") ON DELETE restrict ON UPDATE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX "seo_calendar_items_uid_uq" ON "seo_calendar_items" USING btree ("item_uid");--> statement-breakpoint
CREATE INDEX "idx_seo_calendar_items_site_date" ON "seo_calendar_items" USING btree ("site_id","scheduled_for");--> statement-breakpoint
CREATE UNIQUE INDEX "seo_calendar_plans_uid_uq" ON "seo_calendar_plans" USING btree ("plan_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "seo_calendar_plans_active_site_uq" ON "seo_calendar_plans" USING btree ("site_id") WHERE "seo_calendar_plans"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "seo_calendar_plans_run_uq" ON "seo_calendar_plans" USING btree ("generated_by_run_id");--> statement-breakpoint
CREATE INDEX "idx_seo_calendar_plans_site_generated" ON "seo_calendar_plans" USING btree ("site_id","generated_at");--> statement-breakpoint
ALTER TABLE "agent_evidence_ledger" ADD CONSTRAINT "agent_evidence_ledger_kind_ck" CHECK ("agent_evidence_ledger"."kind" IN (
    'catalog', 'search_performance', 'site_analytics',
    'public_site', 'keyword_demand', 'serp'
  ));