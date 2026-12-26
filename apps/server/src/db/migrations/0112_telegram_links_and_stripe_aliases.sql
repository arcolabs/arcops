CREATE TABLE "telegram_customer_links" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"tg_user_id" bigint NOT NULL,
	"tg_username" text,
	"product_user_id" integer,
	"email" text,
	"verified" boolean DEFAULT false NOT NULL,
	"verified_via" text,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "telegram_link_tokens" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"token_hash" text NOT NULL,
	"product_user_id" integer,
	"email" text,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"consumed_by_tg_user_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "sites" ADD COLUMN "stripe_app_aliases_json" jsonb;--> statement-breakpoint
ALTER TABLE "telegram_customer_links" ADD CONSTRAINT "telegram_customer_links_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_link_tokens" ADD CONSTRAINT "telegram_link_tokens_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "telegram_customer_links_site_tg_user_uq" ON "telegram_customer_links" USING btree ("site_id","tg_user_id");--> statement-breakpoint
CREATE INDEX "idx_telegram_customer_links_site_product_user" ON "telegram_customer_links" USING btree ("site_id","product_user_id");--> statement-breakpoint
CREATE INDEX "idx_telegram_customer_links_site_email" ON "telegram_customer_links" USING btree ("site_id","email");--> statement-breakpoint
CREATE UNIQUE INDEX "telegram_link_tokens_hash_uq" ON "telegram_link_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "idx_telegram_link_tokens_site_expires" ON "telegram_link_tokens" USING btree ("site_id","expires_at");--> statement-breakpoint
UPDATE "sites" SET "stripe_app_aliases_json" = '["clipforge"]'::jsonb WHERE lower(split_part(regexp_replace(rtrim("domain", '/'), '^https?://', ''), ':', 1)) IN ('clipforge.example.com', 'www.clipforge.example.com') AND "stripe_app_aliases_json" IS NULL;--> statement-breakpoint
UPDATE "sites" SET "stripe_app_aliases_json" = '["examplereel"]'::jsonb WHERE lower(split_part(regexp_replace(rtrim("domain", '/'), '^https?://', ''), ':', 1)) IN ('movie.example.com', 'www.movie.example.com') AND "stripe_app_aliases_json" IS NULL;