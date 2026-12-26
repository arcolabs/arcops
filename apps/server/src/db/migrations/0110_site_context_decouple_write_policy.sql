ALTER TABLE "site_context_node_versions" DROP CONSTRAINT "site_context_node_versions_write_policy";--> statement-breakpoint
ALTER TABLE "site_context_nodes" DROP CONSTRAINT "site_context_nodes_write_policy";--> statement-breakpoint
ALTER TABLE "site_context_node_versions" DROP CONSTRAINT "site_context_node_versions_agent_run_id_agent_runs_id_fk";--> statement-breakpoint
UPDATE "site_context_nodes" SET "write_policy" = 'system_sync' WHERE "write_policy" = 'employee_auto';--> statement-breakpoint
UPDATE "site_context_node_versions" SET "write_policy" = 'system_sync' WHERE "write_policy" = 'employee_auto';--> statement-breakpoint
ALTER TABLE "site_context_node_versions" ADD CONSTRAINT "site_context_node_versions_write_policy" CHECK ("site_context_node_versions"."write_policy" IN ('human_review','system_sync','ci_sync','employee_auto'));--> statement-breakpoint
ALTER TABLE "site_context_nodes" ADD CONSTRAINT "site_context_nodes_write_policy" CHECK ("site_context_nodes"."write_policy" IN ('human_review','system_sync','ci_sync','employee_auto'));
