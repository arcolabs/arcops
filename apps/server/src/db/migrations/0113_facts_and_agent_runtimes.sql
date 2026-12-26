CREATE TABLE "agent_jobs" (
	"id" serial PRIMARY KEY NOT NULL,
	"job_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"kind" text DEFAULT 'draft_reply' NOT NULL,
	"thread_id" integer NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"claimed_by_runtime_id" integer,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"result_draft_id" integer,
	"log_tail" text,
	"error_message" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_jobs_kind_ck" CHECK ("agent_jobs"."kind" IN ('draft_reply')),
	CONSTRAINT "agent_jobs_status_ck" CHECK ("agent_jobs"."status" IN ('queued','claimed','running','completed','failed','canceled'))
);
--> statement-breakpoint
CREATE TABLE "agent_runtimes" (
	"id" serial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"runtime_uid" text NOT NULL,
	"machine_name" text NOT NULL,
	"capabilities_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"last_heartbeat_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" text DEFAULT 'online' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_runtimes_status_ck" CHECK ("agent_runtimes"."status" IN ('online','offline'))
);
--> statement-breakpoint
ALTER TABLE "site_context_node_versions" ADD COLUMN "fact_kind" text DEFAULT 'general' NOT NULL;--> statement-breakpoint
ALTER TABLE "site_context_node_versions" ADD COLUMN "stale_after" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "site_context_node_versions" ADD COLUMN "source_commit_sha" text;--> statement-breakpoint
ALTER TABLE "site_context_nodes" ADD COLUMN "fact_kind" text DEFAULT 'general' NOT NULL;--> statement-breakpoint
ALTER TABLE "site_context_nodes" ADD COLUMN "stale_after" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "site_context_nodes" ADD COLUMN "source_commit_sha" text;--> statement-breakpoint
ALTER TABLE "agent_jobs" ADD CONSTRAINT "agent_jobs_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_jobs" ADD CONSTRAINT "agent_jobs_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_jobs" ADD CONSTRAINT "agent_jobs_thread_id_inbox_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."inbox_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_jobs" ADD CONSTRAINT "agent_jobs_claimed_by_runtime_id_agent_runtimes_id_fk" FOREIGN KEY ("claimed_by_runtime_id") REFERENCES "public"."agent_runtimes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_jobs" ADD CONSTRAINT "agent_jobs_result_draft_id_inbox_drafts_id_fk" FOREIGN KEY ("result_draft_id") REFERENCES "public"."inbox_drafts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runtimes" ADD CONSTRAINT "agent_runtimes_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_jobs_job_uid_uq" ON "agent_jobs" USING btree ("job_uid");--> statement-breakpoint
CREATE INDEX "idx_agent_jobs_org_status_created" ON "agent_jobs" USING btree ("org_id","status","created_at");--> statement-breakpoint
CREATE INDEX "idx_agent_jobs_thread_created" ON "agent_jobs" USING btree ("site_id","thread_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_agent_jobs_runtime_status" ON "agent_jobs" USING btree ("claimed_by_runtime_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_runtimes_runtime_uid_uq" ON "agent_runtimes" USING btree ("runtime_uid");--> statement-breakpoint
CREATE INDEX "idx_agent_runtimes_org_status" ON "agent_runtimes" USING btree ("org_id","status","last_heartbeat_at");--> statement-breakpoint
CREATE INDEX "idx_site_context_nodes_site_fact_kind" ON "site_context_nodes" USING btree ("site_id","fact_kind");--> statement-breakpoint
ALTER TABLE "site_context_node_versions" ADD CONSTRAINT "site_context_node_versions_fact_kind" CHECK ("site_context_node_versions"."fact_kind" IN ('general','auto_derived','policy'));--> statement-breakpoint
ALTER TABLE "site_context_nodes" ADD CONSTRAINT "site_context_nodes_fact_kind" CHECK ("site_context_nodes"."fact_kind" IN ('general','auto_derived','policy'));