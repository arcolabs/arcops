CREATE TABLE "user_alerts" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_alerts_kind_ck" CHECK ("user_alerts"."kind" IN ('github_access', 'gsc_access', 'work_needs_user'))
);
--> statement-breakpoint
CREATE TABLE "weekly_report_deliveries" (
	"id" serial PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"week_start" text NOT NULL,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "weekly_reports" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"org_id" text NOT NULL,
	"week_start" text NOT NULL,
	"timezone" text NOT NULL,
	"snapshot_json" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user_alerts" ADD CONSTRAINT "user_alerts_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weekly_report_deliveries" ADD CONSTRAINT "weekly_report_deliveries_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weekly_reports" ADD CONSTRAINT "weekly_reports_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_alerts_site_kind_created_idx" ON "user_alerts" USING btree ("site_id","kind","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "weekly_report_deliveries_user_week_uq" ON "weekly_report_deliveries" USING btree ("user_id","week_start");--> statement-breakpoint
CREATE UNIQUE INDEX "weekly_reports_site_week_uq" ON "weekly_reports" USING btree ("site_id","week_start");--> statement-breakpoint
CREATE INDEX "weekly_reports_org_week_idx" ON "weekly_reports" USING btree ("org_id","week_start");