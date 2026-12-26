ALTER TABLE "growth_work_cards" DROP CONSTRAINT "growth_work_cards_change_kind_ck";--> statement-breakpoint
ALTER TABLE "growth_work_cards" DROP CONSTRAINT "growth_work_cards_primary_metric_ck";--> statement-breakpoint
ALTER TABLE "organic_opportunities" DROP CONSTRAINT "organic_opportunities_type_ck";--> statement-breakpoint
ALTER TABLE "growth_work_cards" ADD CONSTRAINT "growth_work_cards_change_kind_ck" CHECK ("growth_work_cards"."change_kind" IN ('snippet_metadata', 'existing_page', 'new_page', 'technical_seo', 'internal_link', 'authority_asset'));--> statement-breakpoint
ALTER TABLE "growth_work_cards" ADD CONSTRAINT "growth_work_cards_primary_metric_ck" CHECK ("growth_work_cards"."primary_metric" IN ('search_ctr', 'organic_clicks', 'organic_sessions', 'crawl_indexing', 'qualified_conversion'));--> statement-breakpoint
ALTER TABLE "organic_opportunities" ADD CONSTRAINT "organic_opportunities_type_ck" CHECK ("organic_opportunities"."type" IN ('search_ctr_gap', 'agent_discovered'));