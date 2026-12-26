ALTER TABLE "organic_opportunities" DROP CONSTRAINT "organic_opportunities_type_ck";--> statement-breakpoint
ALTER TABLE "organic_opportunities" ADD COLUMN "responsibility" text;--> statement-breakpoint
ALTER TABLE "organic_opportunities" ADD COLUMN "action_family" text;--> statement-breakpoint
ALTER TABLE "organic_opportunities" ADD COLUMN "target_page_url" text;--> statement-breakpoint
ALTER TABLE "organic_opportunities" ADD COLUMN "primary_query" text;--> statement-breakpoint
ALTER TABLE "organic_opportunities" ADD COLUMN "title" text;--> statement-breakpoint
ALTER TABLE "organic_opportunities" ADD COLUMN "why_now" text;--> statement-breakpoint
ALTER TABLE "organic_opportunities" ADD COLUMN "expected_outcome" text;--> statement-breakpoint
ALTER TABLE "organic_opportunities" ADD COLUMN "user_priority" text;--> statement-breakpoint
ALTER TABLE "organic_opportunities" ADD COLUMN "agent_rank" integer;--> statement-breakpoint
ALTER TABLE "organic_opportunities" ADD COLUMN "evidence_refs_json" jsonb;--> statement-breakpoint
ALTER TABLE "organic_opportunities" ADD COLUMN "last_evaluated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "organic_opportunities" ADD CONSTRAINT "organic_opportunities_type_ck" CHECK ("organic_opportunities"."type" IN ('search_ctr_gap', 'agent_discovered', 'patrol'));--> statement-breakpoint
ALTER TABLE "organic_opportunities" ADD CONSTRAINT "organic_opportunities_responsibility_ck" CHECK ("organic_opportunities"."responsibility" IN ('index_health', 'page_improvement', 'coverage_expansion'));--> statement-breakpoint
ALTER TABLE "organic_opportunities" ADD CONSTRAINT "organic_opportunities_action_family_ck" CHECK ("organic_opportunities"."action_family" IN ('new_page', 'existing_page'));--> statement-breakpoint
ALTER TABLE "organic_opportunities" ADD CONSTRAINT "organic_opportunities_user_priority_ck" CHECK ("organic_opportunities"."user_priority" IN ('vetoed', 'boosted'));--> statement-breakpoint
CREATE INDEX "organic_opportunities_site_status_rank" ON "organic_opportunities" USING btree ("site_id","status","agent_rank");