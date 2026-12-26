CREATE TABLE "directories" (
	"id" serial PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"homepage_url" text NOT NULL,
	"submission_url" text,
	"category" text,
	"curated_slug" text,
	"source" text NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "directories_slug_unique" UNIQUE("slug"),
	CONSTRAINT "directories_source_chk" CHECK ("directories"."source" IN ('curated','manual')),
	CONSTRAINT "directories_slug_fmt" CHECK ("directories"."slug" ~ '^[a-z0-9-]+$')
);
--> statement-breakpoint
CREATE TABLE "site_directory_submissions" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"directory_id" integer NOT NULL,
	"status" text DEFAULT 'planned' NOT NULL,
	"submitted_at" timestamp with time zone,
	"listing_url" text,
	"utm_campaign_id" integer,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sds_status_chk" CHECK ("site_directory_submissions"."status" IN ('planned','submitted','live','rejected'))
);
--> statement-breakpoint
ALTER TABLE "site_directory_submissions" ADD CONSTRAINT "site_directory_submissions_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_directory_submissions" ADD CONSTRAINT "site_directory_submissions_directory_id_directories_id_fk" FOREIGN KEY ("directory_id") REFERENCES "public"."directories"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_directory_submissions" ADD CONSTRAINT "site_directory_submissions_utm_campaign_id_campaigns_id_fk" FOREIGN KEY ("utm_campaign_id") REFERENCES "public"."campaigns"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_directories_active_source" ON "directories" USING btree ("is_active","source");--> statement-breakpoint
CREATE UNIQUE INDEX "sds_site_dir_uq" ON "site_directory_submissions" USING btree ("site_id","directory_id");--> statement-breakpoint
CREATE INDEX "idx_sds_site" ON "site_directory_submissions" USING btree ("site_id");--> statement-breakpoint
CREATE INDEX "idx_sds_directory" ON "site_directory_submissions" USING btree ("directory_id");