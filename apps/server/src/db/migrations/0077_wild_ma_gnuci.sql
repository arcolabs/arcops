CREATE TABLE "spend_stops" (
	"id" serial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"provider" text,
	"reason" text NOT NULL,
	"detail_json" jsonb,
	"tripped_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cleared_at" timestamp with time zone,
	"cleared_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "spend_stops_provider_ck" CHECK ("spend_stops"."provider" IS NULL OR "spend_stops"."provider" IN ('model', 'dataforseo', 'anysearch'))
);
--> statement-breakpoint
ALTER TABLE "spend_stops" ADD CONSTRAINT "spend_stops_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "spend_stops" ADD CONSTRAINT "spend_stops_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "spend_stops_active_uq" ON "spend_stops" USING btree ("org_id","site_id",COALESCE("provider", '')) WHERE "spend_stops"."cleared_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_spend_stops_site" ON "spend_stops" USING btree ("org_id","site_id","tripped_at");