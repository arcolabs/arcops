CREATE TABLE "inbox_thread_decisions" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"thread_id" integer NOT NULL,
	"message_id" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"profile" text NOT NULL,
	"rubric_version" text DEFAULT 'v1' NOT NULL,
	"model" text DEFAULT 'gemini-decision-2' NOT NULL,
	"intent" text,
	"intent_confidence" real,
	"quality_score" real,
	"severity_score" real,
	"score_confidence" real,
	"suppress_probability" real,
	"signals_json" jsonb,
	"action_taken" text,
	"input_tokens" integer,
	"latency_ms" integer,
	"last_error" text,
	"evaluated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_thread_decisions_status_ck" CHECK ("inbox_thread_decisions"."status" IN ('pending', 'completed', 'failed', 'skipped')),
	CONSTRAINT "inbox_thread_decisions_attempt_count_ck" CHECK ("inbox_thread_decisions"."attempt_count" >= 0),
	CONSTRAINT "inbox_thread_decisions_profile_ck" CHECK ("inbox_thread_decisions"."profile" IN ('lead_gen', 'saas_support')),
	CONSTRAINT "inbox_thread_decisions_action_ck" CHECK ("inbox_thread_decisions"."action_taken" IS NULL OR "inbox_thread_decisions"."action_taken" IN ('none', 'scored_only', 'suppressed_noise', 'flagged_urgent'))
);
--> statement-breakpoint
ALTER TABLE "inbox_thread_decisions" ADD CONSTRAINT "inbox_thread_decisions_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_thread_decisions" ADD CONSTRAINT "inbox_thread_decisions_thread_id_inbox_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."inbox_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_thread_decisions" ADD CONSTRAINT "inbox_thread_decisions_message_id_inbox_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."inbox_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "inbox_thread_decisions_thread_uq" ON "inbox_thread_decisions" USING btree ("thread_id");--> statement-breakpoint
CREATE INDEX "inbox_thread_decisions_claim_idx" ON "inbox_thread_decisions" USING btree ("status","available_at");--> statement-breakpoint
CREATE INDEX "inbox_thread_decisions_site_idx" ON "inbox_thread_decisions" USING btree ("site_id","evaluated_at");