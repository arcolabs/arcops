CREATE TABLE "site_context_node_versions" (
	"id" serial PRIMARY KEY NOT NULL,
	"node_id" integer NOT NULL,
	"version" integer NOT NULL,
	"title" text,
	"body_md" text,
	"frontmatter" jsonb,
	"change_type" text NOT NULL,
	"changed_by_type" text NOT NULL,
	"changed_by_ref" text,
	"agent_run_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "site_context_node_versions_change_type" CHECK ("site_context_node_versions"."change_type" IN ('added','edited','removed')),
	CONSTRAINT "site_context_node_versions_changed_by" CHECK ("site_context_node_versions"."changed_by_type" IN ('human','agent'))
);
--> statement-breakpoint
CREATE TABLE "site_context_nodes" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"parent_id" integer,
	"kind" text NOT NULL,
	"slug" text NOT NULL,
	"path" text NOT NULL,
	"title" text NOT NULL,
	"owners" jsonb,
	"domains" jsonb,
	"related_node_ids" jsonb,
	"body_md" text,
	"frontmatter" jsonb,
	"status" text DEFAULT 'active' NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"source" text DEFAULT 'human' NOT NULL,
	"updated_by_email" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "site_context_nodes_kind" CHECK ("site_context_nodes"."kind" IN ('root','domain','subdomain','leaf')),
	CONSTRAINT "site_context_nodes_status" CHECK ("site_context_nodes"."status" IN ('active','stale','unavailable')),
	CONSTRAINT "site_context_nodes_source" CHECK ("site_context_nodes"."source" IN ('human','agent'))
);
--> statement-breakpoint
ALTER TABLE "site_context_node_versions" ADD CONSTRAINT "site_context_node_versions_node_id_site_context_nodes_id_fk" FOREIGN KEY ("node_id") REFERENCES "public"."site_context_nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_context_node_versions" ADD CONSTRAINT "site_context_node_versions_agent_run_id_agent_runs_id_fk" FOREIGN KEY ("agent_run_id") REFERENCES "public"."agent_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_context_nodes" ADD CONSTRAINT "site_context_nodes_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_context_nodes" ADD CONSTRAINT "site_context_nodes_parent_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."site_context_nodes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "site_context_node_versions_node_version_uq" ON "site_context_node_versions" USING btree ("node_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "site_context_nodes_site_path_uq" ON "site_context_nodes" USING btree ("site_id","path");--> statement-breakpoint
CREATE INDEX "idx_site_context_nodes_site_parent" ON "site_context_nodes" USING btree ("site_id","parent_id");