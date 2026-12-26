ALTER TABLE "seo_calendar_items" ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'planned' NOT NULL;--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'seo_calendar_items_status_ck'
      AND conrelid = 'seo_calendar_items'::regclass
  ) THEN
    ALTER TABLE "seo_calendar_items"
      ADD CONSTRAINT "seo_calendar_items_status_ck"
      CHECK ("seo_calendar_items"."status" IN ('planned', 'skipped', 'started'));
  END IF;
END $$;