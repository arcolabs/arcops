CREATE TABLE "ops_alert_deliveries" (
	"dedupe_key" text PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"site_id" integer,
	"last_sent_at" timestamp with time zone NOT NULL,
	"last_status" text,
	"send_count" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ops_alert_deliveries" ADD CONSTRAINT "ops_alert_deliveries_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;