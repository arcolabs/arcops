ALTER TABLE "agent_evidence_ledger" DROP CONSTRAINT "agent_evidence_ledger_kind_ck";--> statement-breakpoint
ALTER TABLE "agent_evidence_ledger" ADD CONSTRAINT "agent_evidence_ledger_kind_ck" CHECK ("agent_evidence_ledger"."kind" IN (
    'catalog', 'search_performance', 'site_analytics',
    'public_site', 'keyword_demand', 'serp', 'site_pages', 'index_status'
  ));