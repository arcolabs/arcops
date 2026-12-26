CREATE TABLE "seo_calendar_item_assessments" (
	"id" serial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"item_id" integer NOT NULL,
	"kind" text NOT NULL,
	"verdict" text NOT NULL,
	"score" real,
	"threshold" real,
	"detail_json" jsonb,
	"model" text,
	"cost_usd" real,
	"assessed_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "seo_calendar_item_assessments_kind_ck" CHECK ("seo_calendar_item_assessments"."kind" IN ('intent_fit', 'cannibalization')),
	CONSTRAINT "seo_calendar_item_assessments_verdict_ck" CHECK ("seo_calendar_item_assessments"."verdict" IN ('pass', 'risk', 'unavailable'))
);
--> statement-breakpoint
ALTER TABLE "seo_calendar_item_assessments" ADD CONSTRAINT "seo_calendar_item_assessments_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "seo_calendar_item_assessments" ADD CONSTRAINT "seo_calendar_item_assessments_item_id_seo_calendar_items_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."seo_calendar_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "seo_calendar_item_assessments_item_kind_uq" ON "seo_calendar_item_assessments" USING btree ("item_id","kind");--> statement-breakpoint
CREATE INDEX "seo_calendar_item_assessments_site" ON "seo_calendar_item_assessments" USING btree ("site_id");