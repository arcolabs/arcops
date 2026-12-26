ALTER TABLE "platform_product_entitlements" ADD COLUMN "trial_used_at" timestamp with time zone;--> statement-breakpoint
UPDATE "platform_product_entitlements"
SET "trial_used_at" = "created_at"
WHERE "stripe_subscription_id" IS NOT NULL;
