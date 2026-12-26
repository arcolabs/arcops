CREATE TABLE "site_authority_snapshots" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "site_authority_snapshots_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"week_start" date NOT NULL,
	"referring_domains" integer,
	"referring_main_domains" integer,
	"backlinks" integer,
	"dofollow_referring_domains" integer,
	"rank" integer,
	"spam_score" integer,
	"broken_backlinks" integer,
	"new_referring_domains" integer,
	"lost_referring_domains" integer,
	"top_targets" jsonb,
	"linked_pages" jsonb,
	"linked_pages_complete" boolean DEFAULT false NOT NULL,
	"summary" jsonb,
	"provider_receipts" jsonb,
	"fetched_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_evidence_ledger" DROP CONSTRAINT "agent_evidence_ledger_kind_ck";--> statement-breakpoint
ALTER TABLE "site_authority_snapshots" ADD CONSTRAINT "site_authority_snapshots_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_authority_snapshots" ADD CONSTRAINT "site_authority_snapshots_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "site_authority_snapshots_site_week_uq" ON "site_authority_snapshots" USING btree ("site_id","week_start");--> statement-breakpoint
CREATE INDEX "site_authority_snapshots_org_site_week_idx" ON "site_authority_snapshots" USING btree ("org_id","site_id","week_start");--> statement-breakpoint
ALTER TABLE "agent_evidence_ledger" ADD CONSTRAINT "agent_evidence_ledger_kind_ck" CHECK ("agent_evidence_ledger"."kind" IN (
    'catalog', 'search_performance', 'site_analytics',
    'public_site', 'keyword_demand', 'serp', 'site_pages', 'index_status', 'authority'
  ));