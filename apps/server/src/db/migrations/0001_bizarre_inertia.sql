CREATE TABLE "site_profiles" (
	"site_id" integer PRIMARY KEY NOT NULL,
	"product_name" text,
	"tagline" text,
	"one_liner" text,
	"description_short" text,
	"description_long" text,
	"category" text,
	"primary_url" text,
	"logo_url" text,
	"pricing_model" text,
	"starting_price_usd" numeric(10, 2),
	"target_audience" text,
	"key_features" jsonb,
	"social" jsonb,
	"founded_year" integer,
	"notes_md" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "site_profiles_tagline_len" CHECK ("site_profiles"."tagline" IS NULL OR length("site_profiles"."tagline") <= 80),
	CONSTRAINT "site_profiles_one_liner_len" CHECK ("site_profiles"."one_liner" IS NULL OR length("site_profiles"."one_liner") <= 160),
	CONSTRAINT "site_profiles_desc_short_len" CHECK ("site_profiles"."description_short" IS NULL OR length("site_profiles"."description_short") <= 300),
	CONSTRAINT "site_profiles_desc_long_len" CHECK ("site_profiles"."description_long" IS NULL OR length("site_profiles"."description_long") <= 500),
	CONSTRAINT "site_profiles_target_audience_len" CHECK ("site_profiles"."target_audience" IS NULL OR length("site_profiles"."target_audience") <= 120),
	CONSTRAINT "site_profiles_pricing_model" CHECK ("site_profiles"."pricing_model" IS NULL OR "site_profiles"."pricing_model" IN ('free','freemium','paid','trial')),
	CONSTRAINT "site_profiles_founded_year" CHECK ("site_profiles"."founded_year" IS NULL OR ("site_profiles"."founded_year" >= 1900 AND "site_profiles"."founded_year" <= 2100))
);
--> statement-breakpoint
ALTER TABLE "site_profiles" ADD CONSTRAINT "site_profiles_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;