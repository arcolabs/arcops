ALTER TABLE "agent_runtimes" ADD COLUMN IF NOT EXISTS "site_ids_json" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runtimes" ADD COLUMN IF NOT EXISTS "owner_user_id" text;--> statement-breakpoint
ALTER TABLE "agent_runtimes" ADD COLUMN IF NOT EXISTS "dispatch_policy" text DEFAULT 'private' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runtimes" ADD COLUMN IF NOT EXISTS "allowed_dispatcher_user_ids_json" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
UPDATE "agent_runtimes" SET "site_ids_json" = jsonb_build_array("site_id") WHERE "site_id" IS NOT NULL AND "site_ids_json" = '[]'::jsonb;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'agent_runtimes_owner_user_id_user_id_fk'
      AND conrelid = 'agent_runtimes'::regclass
  ) THEN
    ALTER TABLE "agent_runtimes"
      ADD CONSTRAINT "agent_runtimes_owner_user_id_user_id_fk"
      FOREIGN KEY ("owner_user_id") REFERENCES "public"."user"("id")
      ON DELETE set null ON UPDATE no action;
  END IF;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_agent_runtimes_org_owner" ON "agent_runtimes" USING btree ("org_id","owner_user_id");--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'agent_runtimes_dispatch_policy_ck'
      AND conrelid = 'agent_runtimes'::regclass
  ) THEN
    ALTER TABLE "agent_runtimes"
      ADD CONSTRAINT "agent_runtimes_dispatch_policy_ck"
      CHECK ("agent_runtimes"."dispatch_policy" IN ('private','specific_members','workspace'));
  END IF;
END $$;