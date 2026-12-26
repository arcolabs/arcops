ALTER TABLE "inbox_messages" ADD COLUMN IF NOT EXISTS "content_fingerprint" text;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD COLUMN IF NOT EXISTS "classification" text;--> statement-breakpoint
ALTER TABLE "inbox_threads" ADD COLUMN IF NOT EXISTS "classification_reason" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_inbox_messages_fingerprint_received" ON "inbox_messages" USING btree ("content_fingerprint","received_at" DESC) WHERE "inbox_messages"."content_fingerprint" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_jobs" ADD COLUMN IF NOT EXISTS "trigger_message_id" integer;--> statement-breakpoint
ALTER TABLE "agent_jobs" ADD COLUMN IF NOT EXISTS "covered_message_id" integer;--> statement-breakpoint
ALTER TABLE "agent_jobs" ADD COLUMN IF NOT EXISTS "manual_override" boolean NOT NULL DEFAULT false;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'agent_jobs_trigger_message_id_inbox_messages_id_fk'
      AND conrelid = 'agent_jobs'::regclass
  ) THEN
    ALTER TABLE "agent_jobs"
      ADD CONSTRAINT "agent_jobs_trigger_message_id_inbox_messages_id_fk"
      FOREIGN KEY ("trigger_message_id") REFERENCES "public"."inbox_messages"("id")
      ON DELETE set null ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'agent_jobs_covered_message_id_inbox_messages_id_fk'
      AND conrelid = 'agent_jobs'::regclass
  ) THEN
    ALTER TABLE "agent_jobs"
      ADD CONSTRAINT "agent_jobs_covered_message_id_inbox_messages_id_fk"
      FOREIGN KEY ("covered_message_id") REFERENCES "public"."inbox_messages"("id")
      ON DELETE set null ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'inbox_threads_classification_ck'
      AND conrelid = 'inbox_threads'::regclass
  ) THEN
    ALTER TABLE "inbox_threads"
      ADD CONSTRAINT "inbox_threads_classification_ck"
      CHECK ("inbox_threads"."classification" IS NULL OR "inbox_threads"."classification" IN ('support', 'marketing', 'phishing', 'spam', 'auto_reply'));
  END IF;
END $$;
