CREATE TABLE IF NOT EXISTS "gsc_sitemap_snapshots" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"snapshot_date" text NOT NULL,
	"sitemap_path" text NOT NULL,
	"type" text DEFAULT 'unknown' NOT NULL,
	"is_pending" boolean DEFAULT false NOT NULL,
	"is_sitemaps_index" boolean DEFAULT false NOT NULL,
	"errors" integer DEFAULT 0 NOT NULL,
	"warnings" integer DEFAULT 0 NOT NULL,
	"submitted_urls" integer DEFAULT 0 NOT NULL,
	"indexed_urls" integer DEFAULT 0 NOT NULL,
	"last_submitted" timestamp with time zone,
	"last_downloaded" timestamp with time zone,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "gsc_index_samples" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"sampled_date" text NOT NULL,
	"url" text NOT NULL,
	"verdict" text,
	"coverage_state" text,
	"indexing_state" text,
	"page_fetch_state" text,
	"last_crawl_time" timestamp with time zone,
	"google_canonical" text,
	"inspected_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "gsc_sitemap_snapshots" ADD CONSTRAINT "gsc_sitemap_snapshots_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "gsc_index_samples" ADD CONSTRAINT "gsc_index_samples_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "gsc_sitemap_snapshots_site_date_path_uq" ON "gsc_sitemap_snapshots" USING btree ("site_id","snapshot_date","sitemap_path");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_gsc_sitemap_snapshots_site_date" ON "gsc_sitemap_snapshots" USING btree ("site_id","snapshot_date");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "gsc_index_samples_site_date_url_uq" ON "gsc_index_samples" USING btree ("site_id","sampled_date","url");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_gsc_index_samples_site_date" ON "gsc_index_samples" USING btree ("site_id","sampled_date");
