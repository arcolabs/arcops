CREATE TABLE "agent_action_attempts" (
	"id" serial PRIMARY KEY NOT NULL,
	"action_id" integer NOT NULL,
	"attempt_number" integer NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"result_json" jsonb,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "agent_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"source_id" integer,
	"source_type" text NOT NULL,
	"site_id" integer,
	"external_id" text,
	"idempotency_key" text NOT NULL,
	"payload_json" jsonb,
	"status" text DEFAULT 'pending' NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	"error" text
);
--> statement-breakpoint
CREATE TABLE "agent_runs" (
	"id" serial PRIMARY KEY NOT NULL,
	"event_id" integer,
	"workflow_type" text NOT NULL,
	"site_id" integer,
	"model" text,
	"prompt_version" text,
	"input_summary" text,
	"context_refs_json" jsonb,
	"output_json" jsonb,
	"risk_level" text DEFAULT 'low' NOT NULL,
	"confidence" real,
	"status" text DEFAULT 'running' NOT NULL,
	"error" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "agent_sources" (
	"id" serial PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"site_id" integer,
	"name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"config_json" jsonb,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "issue_actions" (
	"id" serial PRIMARY KEY NOT NULL,
	"issue_id" integer,
	"created_by_run_id" integer,
	"action_type" text NOT NULL,
	"payload_json" jsonb,
	"payload_preview" text,
	"payload_hash" text NOT NULL,
	"risk_level" text DEFAULT 'low' NOT NULL,
	"approval_state" text DEFAULT 'required' NOT NULL,
	"execution_state" text DEFAULT 'pending' NOT NULL,
	"policy_decision_json" jsonb,
	"result_json" jsonb,
	"approved_by_email" text,
	"approved_at" timestamp with time zone,
	"edited_by_email" text,
	"edited_at" timestamp with time zone,
	"executed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "issue_activity" (
	"id" serial PRIMARY KEY NOT NULL,
	"issue_id" integer NOT NULL,
	"actor_type" text NOT NULL,
	"actor_ref" text,
	"event_type" text NOT NULL,
	"body_md" text,
	"metadata_json" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "issues" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer,
	"source_type" text NOT NULL,
	"source_ref" text,
	"created_by_run_id" integer,
	"title" text NOT NULL,
	"description_md" text,
	"status" text DEFAULT 'open' NOT NULL,
	"priority" text DEFAULT 'normal' NOT NULL,
	"risk_level" text DEFAULT 'low' NOT NULL,
	"assignee_email" text,
	"due_at" timestamp with time zone,
	"snoozed_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "site_agent_policies" (
	"site_id" integer PRIMARY KEY NOT NULL,
	"autonomy_level" text DEFAULT 'operate' NOT NULL,
	"enabled_workflows_json" jsonb,
	"allowed_actions_json" jsonb,
	"manual_only_rules_json" jsonb,
	"risk_thresholds_json" jsonb,
	"tone" text,
	"signature" text,
	"escalation_rules_json" jsonb,
	"rate_limits_json" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "site_knowledge_refs" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer,
	"file_path" text NOT NULL,
	"title" text,
	"content_hash" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_action_attempts" ADD CONSTRAINT "agent_action_attempts_action_id_issue_actions_id_fk" FOREIGN KEY ("action_id") REFERENCES "public"."issue_actions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_events" ADD CONSTRAINT "agent_events_source_id_agent_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."agent_sources"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_events" ADD CONSTRAINT "agent_events_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_event_id_agent_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."agent_events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_sources" ADD CONSTRAINT "agent_sources_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_actions" ADD CONSTRAINT "issue_actions_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_actions" ADD CONSTRAINT "issue_actions_created_by_run_id_agent_runs_id_fk" FOREIGN KEY ("created_by_run_id") REFERENCES "public"."agent_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_activity" ADD CONSTRAINT "issue_activity_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issues" ADD CONSTRAINT "issues_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issues" ADD CONSTRAINT "issues_created_by_run_id_agent_runs_id_fk" FOREIGN KEY ("created_by_run_id") REFERENCES "public"."agent_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_agent_policies" ADD CONSTRAINT "site_agent_policies_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_knowledge_refs" ADD CONSTRAINT "site_knowledge_refs_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_agent_action_attempts_action" ON "agent_action_attempts" USING btree ("action_id","attempt_number");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_events_idempotency_key_uq" ON "agent_events" USING btree ("idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_events_source_external_uq" ON "agent_events" USING btree ("source_type","external_id");--> statement-breakpoint
CREATE INDEX "idx_agent_events_status" ON "agent_events" USING btree ("status","received_at");--> statement-breakpoint
CREATE INDEX "idx_agent_events_site" ON "agent_events" USING btree ("site_id","received_at");--> statement-breakpoint
CREATE INDEX "idx_agent_events_source_type" ON "agent_events" USING btree ("source_type","received_at");--> statement-breakpoint
CREATE INDEX "idx_agent_runs_event" ON "agent_runs" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX "idx_agent_runs_site" ON "agent_runs" USING btree ("site_id","started_at");--> statement-breakpoint
CREATE INDEX "idx_agent_runs_workflow" ON "agent_runs" USING btree ("workflow_type","started_at");--> statement-breakpoint
CREATE INDEX "idx_agent_runs_status" ON "agent_runs" USING btree ("status","started_at");--> statement-breakpoint
CREATE INDEX "idx_agent_sources_type" ON "agent_sources" USING btree ("type");--> statement-breakpoint
CREATE INDEX "idx_agent_sources_site" ON "agent_sources" USING btree ("site_id");--> statement-breakpoint
CREATE INDEX "idx_issue_actions_issue" ON "issue_actions" USING btree ("issue_id");--> statement-breakpoint
CREATE INDEX "idx_issue_actions_run" ON "issue_actions" USING btree ("created_by_run_id");--> statement-breakpoint
CREATE INDEX "idx_issue_actions_queue" ON "issue_actions" USING btree ("approval_state","execution_state","created_at");--> statement-breakpoint
CREATE INDEX "idx_issue_actions_type" ON "issue_actions" USING btree ("action_type","created_at");--> statement-breakpoint
CREATE INDEX "idx_issue_actions_risk" ON "issue_actions" USING btree ("risk_level","created_at");--> statement-breakpoint
CREATE INDEX "idx_issue_activity_issue" ON "issue_activity" USING btree ("issue_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_issues_status_updated" ON "issues" USING btree ("status","updated_at");--> statement-breakpoint
CREATE INDEX "idx_issues_site_status" ON "issues" USING btree ("site_id","status","updated_at");--> statement-breakpoint
CREATE INDEX "idx_issues_risk" ON "issues" USING btree ("risk_level","updated_at");--> statement-breakpoint
CREATE INDEX "idx_issues_priority" ON "issues" USING btree ("priority","updated_at");--> statement-breakpoint
CREATE INDEX "idx_issues_source" ON "issues" USING btree ("source_type","source_ref");--> statement-breakpoint
CREATE INDEX "idx_issues_created_by_run" ON "issues" USING btree ("created_by_run_id");--> statement-breakpoint
CREATE UNIQUE INDEX "site_knowledge_refs_file_path_uq" ON "site_knowledge_refs" USING btree ("file_path");--> statement-breakpoint
CREATE INDEX "idx_site_knowledge_refs_site" ON "site_knowledge_refs" USING btree ("site_id");