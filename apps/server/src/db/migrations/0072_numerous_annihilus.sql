ALTER TABLE "platform_product_entitlements" ADD COLUMN "trial_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "platform_product_entitlements" ADD COLUMN "trial_ends_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "platform_product_entitlements" ADD CONSTRAINT "platform_product_entitlements_trial_ck" CHECK ((
      "platform_product_entitlements"."trial_started_at" IS NULL AND "platform_product_entitlements"."trial_ends_at" IS NULL
    ) OR (
      "platform_product_entitlements"."trial_started_at" IS NOT NULL
      AND "platform_product_entitlements"."trial_ends_at" IS NOT NULL
      AND "platform_product_entitlements"."trial_ends_at" > "platform_product_entitlements"."trial_started_at"
    ));