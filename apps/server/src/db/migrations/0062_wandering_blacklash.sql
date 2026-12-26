CREATE TABLE "agent_evidence_ledger" (
	"id" serial PRIMARY KEY NOT NULL,
	"evidence_ref" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"run_id" integer NOT NULL,
	"kind" text NOT NULL,
	"query_hash" text NOT NULL,
	"query_json" jsonb NOT NULL,
	"snapshot_hash" text NOT NULL,
	"snapshot_json" jsonb NOT NULL,
	"freshness" text NOT NULL,
	"coverage" text NOT NULL,
	"row_count" integer NOT NULL,
	"data_from" text,
	"data_through" text,
	"source_last_sync_at" timestamp with time zone,
	"generated_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_evidence_ledger_ref_ck" CHECK ("agent_evidence_ledger"."evidence_ref" ~ '^evr_[a-f0-9]{64}$'),
	CONSTRAINT "agent_evidence_ledger_kind_ck" CHECK ("agent_evidence_ledger"."kind" IN ('catalog', 'search_performance', 'site_analytics')),
	CONSTRAINT "agent_evidence_ledger_query_hash_ck" CHECK ("agent_evidence_ledger"."query_hash" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "agent_evidence_ledger_snapshot_hash_ck" CHECK ("agent_evidence_ledger"."snapshot_hash" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "agent_evidence_ledger_freshness_ck" CHECK ("agent_evidence_ledger"."freshness" IN ('fresh', 'stale', 'missing')),
	CONSTRAINT "agent_evidence_ledger_row_count_ck" CHECK ("agent_evidence_ledger"."row_count" >= 0),
	CONSTRAINT "agent_evidence_ledger_dates_ck" CHECK ("agent_evidence_ledger"."data_from" IS NULL OR "agent_evidence_ledger"."data_from" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
	CONSTRAINT "agent_evidence_ledger_data_through_ck" CHECK ("agent_evidence_ledger"."data_through" IS NULL OR "agent_evidence_ledger"."data_through" ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
);
--> statement-breakpoint
ALTER TABLE "agent_evidence_ledger" ADD CONSTRAINT "agent_evidence_ledger_run_fk" FOREIGN KEY ("org_id","site_id","run_id") REFERENCES "public"."agent_runs"("org_id","site_id","id") ON DELETE restrict ON UPDATE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_evidence_ledger_ref_uq" ON "agent_evidence_ledger" USING btree ("evidence_ref");--> statement-breakpoint
CREATE INDEX "idx_agent_evidence_ledger_run" ON "agent_evidence_ledger" USING btree ("run_id","generated_at");--> statement-breakpoint
CREATE INDEX "idx_agent_evidence_ledger_site" ON "agent_evidence_ledger" USING btree ("org_id","site_id","generated_at");