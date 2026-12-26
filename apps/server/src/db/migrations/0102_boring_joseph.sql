CREATE TABLE "mika_routines" (
	"id" serial PRIMARY KEY NOT NULL,
	"routine_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer,
	"title" text NOT NULL,
	"instructions_prompt" text NOT NULL,
	"kind" text DEFAULT 'ops' NOT NULL,
	"cadence" text DEFAULT 'daily' NOT NULL,
	"time_hm" text DEFAULT '09:00' NOT NULL,
	"day_of_week" integer,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_run_at" timestamp with time zone,
	"next_run_at" timestamp with time zone,
	"last_run_uid" text,
	"last_run_status" text,
	"last_run_summary" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mika_routines_kind_ck" CHECK ("mika_routines"."kind" IN ('mail', 'seo', 'social', 'code', 'ops')),
	CONSTRAINT "mika_routines_cadence_ck" CHECK ("mika_routines"."cadence" IN ('daily', 'weekly', 'monthly', 'manual'))
);
--> statement-breakpoint
CREATE TABLE "mika_tasks" (
	"id" serial PRIMARY KEY NOT NULL,
	"task_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer,
	"kind" text DEFAULT 'ops' NOT NULL,
	"status" text DEFAULT 'todo' NOT NULL,
	"priority" text DEFAULT 'normal' NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"deliverable_summary" text,
	"mail_thread_id" integer,
	"customer_email" text,
	"social_post_uid" text,
	"page_url" text,
	"github_pr_url" text,
	"branch_name" text,
	"work_card_uid" text,
	"conversation_id" integer,
	"last_run_uid" text,
	"routine_uid" text,
	"action_payload_json" jsonb,
	"due_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mika_tasks_kind_ck" CHECK ("mika_tasks"."kind" IN ('code', 'seo', 'mail', 'social', 'research', 'ops')),
	CONSTRAINT "mika_tasks_status_ck" CHECK ("mika_tasks"."status" IN ('todo', 'in_progress', 'needs_review', 'done', 'canceled')),
	CONSTRAINT "mika_tasks_priority_ck" CHECK ("mika_tasks"."priority" IN ('urgent', 'high', 'normal', 'low'))
);
--> statement-breakpoint
ALTER TABLE "mika_routines" ADD CONSTRAINT "mika_routines_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mika_routines" ADD CONSTRAINT "mika_routines_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mika_tasks" ADD CONSTRAINT "mika_tasks_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mika_tasks" ADD CONSTRAINT "mika_tasks_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mika_tasks" ADD CONSTRAINT "mika_tasks_mail_thread_id_inbox_threads_id_fk" FOREIGN KEY ("mail_thread_id") REFERENCES "public"."inbox_threads"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mika_tasks" ADD CONSTRAINT "mika_tasks_conversation_id_agent_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."agent_conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mika_routines_uid_uq" ON "mika_routines" USING btree ("routine_uid");--> statement-breakpoint
CREATE INDEX "mika_routines_org_enabled_idx" ON "mika_routines" USING btree ("org_id","enabled");--> statement-breakpoint
CREATE INDEX "mika_routines_next_run_idx" ON "mika_routines" USING btree ("enabled","next_run_at");--> statement-breakpoint
CREATE UNIQUE INDEX "mika_tasks_uid_uq" ON "mika_tasks" USING btree ("task_uid");--> statement-breakpoint
CREATE INDEX "mika_tasks_org_status_updated_idx" ON "mika_tasks" USING btree ("org_id","status","updated_at");--> statement-breakpoint
CREATE INDEX "mika_tasks_site_status_updated_idx" ON "mika_tasks" USING btree ("site_id","status","updated_at");--> statement-breakpoint
CREATE INDEX "mika_tasks_mail_thread_idx" ON "mika_tasks" USING btree ("mail_thread_id");