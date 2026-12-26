ALTER TABLE "seo_calendar_items" ADD COLUMN "scheduled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "seo_calendar_plans" ADD COLUMN "employee_timezone" text;--> statement-breakpoint
ALTER TABLE "seo_calendar_plans" ADD COLUMN "daily_start_time" text;--> statement-breakpoint
CREATE INDEX "idx_seo_calendar_items_due" ON "seo_calendar_items" USING btree ("scheduled_at") WHERE "seo_calendar_items"."work_card_id" IS NULL;--> statement-breakpoint
ALTER TABLE "seo_calendar_plans" ADD CONSTRAINT "seo_calendar_plans_daily_start_time_ck" CHECK ("seo_calendar_plans"."daily_start_time" IS NULL OR "seo_calendar_plans"."daily_start_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$');