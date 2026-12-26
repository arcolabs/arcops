CREATE TABLE "employee_session_batches" (
	"id" serial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"thread_id" integer NOT NULL,
	"run_id" integer NOT NULL,
	"project_key" text NOT NULL,
	"session_id" text NOT NULL,
	"subpath" text DEFAULT '' NOT NULL,
	"entries_json" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "employee_session_batches_entries_ck" CHECK (jsonb_typeof("employee_session_batches"."entries_json") = 'array' AND jsonb_array_length("employee_session_batches"."entries_json") > 0)
);
--> statement-breakpoint
ALTER TABLE "agent_runs" DROP CONSTRAINT "agent_runs_lease_ck";--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "lease_token_hash" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "max_turns" integer DEFAULT 8 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "max_budget_usd" real DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "wall_clock_seconds" integer DEFAULT 300 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "task_budget_tokens" integer DEFAULT 40000 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "deadline_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "turns_used" integer;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "input_tokens_used" integer;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "output_tokens_used" integer;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "estimated_cost_usd" real;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "stop_reason" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "result_hash" text;--> statement-breakpoint
ALTER TABLE "employee_session_batches" ADD CONSTRAINT "employee_session_batches_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_session_batches" ADD CONSTRAINT "employee_session_batches_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_session_batches" ADD CONSTRAINT "employee_session_batches_run_fk" FOREIGN KEY ("org_id","site_id","thread_id","run_id") REFERENCES "public"."agent_runs"("org_id","site_id","thread_id","id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "idx_employee_session_batches_load" ON "employee_session_batches" USING btree ("run_id","project_key","session_id","subpath","id");--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_limits_ck" CHECK ("agent_runs"."max_turns" > 0 AND "agent_runs"."max_budget_usd" > 0 AND "agent_runs"."wall_clock_seconds" > 0 AND "agent_runs"."task_budget_tokens" > 0);--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_usage_ck" CHECK (("agent_runs"."turns_used" IS NULL OR "agent_runs"."turns_used" >= 0) AND ("agent_runs"."input_tokens_used" IS NULL OR "agent_runs"."input_tokens_used" >= 0) AND ("agent_runs"."output_tokens_used" IS NULL OR "agent_runs"."output_tokens_used" >= 0) AND ("agent_runs"."estimated_cost_usd" IS NULL OR "agent_runs"."estimated_cost_usd" >= 0));--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_lease_ck" CHECK (("agent_runs"."lease_owner" IS NULL) = ("agent_runs"."lease_expires_at" IS NULL) AND ("agent_runs"."lease_owner" IS NULL) = ("agent_runs"."lease_token_hash" IS NULL));