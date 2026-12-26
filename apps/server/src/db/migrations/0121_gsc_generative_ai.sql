CREATE TABLE "gsc_daily_ai_pages" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"date" text NOT NULL,
	"page" text NOT NULL,
	"clicks" integer DEFAULT 0,
	"impressions" integer DEFAULT 0,
	"ctr" real DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE "gsc_daily_ai_totals" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"date" text NOT NULL,
	"clicks" integer DEFAULT 0,
	"impressions" integer DEFAULT 0,
	"ctr" real DEFAULT 0
);
--> statement-breakpoint
ALTER TABLE "gsc_site_links" ADD COLUMN "binding_uid" text DEFAULT 'gsl_' || replace(gen_random_uuid()::text, '-', '') NOT NULL;--> statement-breakpoint
ALTER TABLE "gsc_site_links" ADD COLUMN "ai_totals_synced_through" text;--> statement-breakpoint
ALTER TABLE "gsc_site_links" ADD COLUMN "ai_pages_synced_through" text;--> statement-breakpoint
ALTER TABLE "gsc_daily_ai_pages" ADD CONSTRAINT "gsc_daily_ai_pages_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_daily_ai_totals" ADD CONSTRAINT "gsc_daily_ai_totals_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "gsc_daily_ai_pages_site_date_page_uq" ON "gsc_daily_ai_pages" USING btree ("site_id","date","page");--> statement-breakpoint
CREATE INDEX "idx_gsc_ai_pages_site_date" ON "gsc_daily_ai_pages" USING btree ("site_id","date");--> statement-breakpoint
CREATE UNIQUE INDEX "gsc_daily_ai_totals_site_date_uq" ON "gsc_daily_ai_totals" USING btree ("site_id","date");--> statement-breakpoint
CREATE INDEX "idx_gsc_ai_totals_site_date" ON "gsc_daily_ai_totals" USING btree ("site_id","date");--> statement-breakpoint
CREATE UNIQUE INDEX "gsc_site_links_binding_uid_uq" ON "gsc_site_links" USING btree ("binding_uid");