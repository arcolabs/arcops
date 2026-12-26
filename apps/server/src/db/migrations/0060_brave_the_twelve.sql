ALTER TABLE "site_context_nodes" DROP CONSTRAINT "site_context_nodes_status";--> statement-breakpoint
ALTER TABLE "site_context_node_versions" ADD COLUMN "owners" jsonb;--> statement-breakpoint
ALTER TABLE "site_context_node_versions" ADD COLUMN "domains" jsonb;--> statement-breakpoint
ALTER TABLE "site_context_node_versions" ADD COLUMN "related_node_ids" jsonb;--> statement-breakpoint
ALTER TABLE "site_context_node_versions" ADD COLUMN "status" text;--> statement-breakpoint
ALTER TABLE "site_context_node_versions" ADD COLUMN "write_policy" text;--> statement-breakpoint
ALTER TABLE "site_context_nodes" ADD COLUMN "write_policy" text DEFAULT 'human_review' NOT NULL;--> statement-breakpoint
UPDATE "site_context_nodes"
SET "write_policy" = 'employee_auto'
WHERE "path" = 'growth-memory';--> statement-breakpoint
UPDATE "site_context_node_versions" AS version
SET
  "owners" = node."owners",
  "domains" = node."domains",
  "related_node_ids" = node."related_node_ids",
  "status" = node."status",
  "write_policy" = node."write_policy"
FROM "site_context_nodes" AS node
WHERE version."node_id" = node."id";--> statement-breakpoint
ALTER TABLE "site_context_node_versions" ALTER COLUMN "status" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "site_context_node_versions" ALTER COLUMN "write_policy" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "site_context_node_versions" ADD CONSTRAINT "site_context_node_versions_status" CHECK ("site_context_node_versions"."status" IN ('active','stale','unavailable','archived'));--> statement-breakpoint
ALTER TABLE "site_context_node_versions" ADD CONSTRAINT "site_context_node_versions_write_policy" CHECK ("site_context_node_versions"."write_policy" IN ('human_review','employee_auto'));--> statement-breakpoint
ALTER TABLE "site_context_nodes" ADD CONSTRAINT "site_context_nodes_write_policy" CHECK ("site_context_nodes"."write_policy" IN ('human_review','employee_auto'));--> statement-breakpoint
ALTER TABLE "site_context_nodes" ADD CONSTRAINT "site_context_nodes_status" CHECK ("site_context_nodes"."status" IN ('active','stale','unavailable','archived'));
