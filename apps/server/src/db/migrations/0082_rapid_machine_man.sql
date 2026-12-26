CREATE TABLE "attention_records" (
	"id" serial PRIMARY KEY NOT NULL,
	"record_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer,
	"kind" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"occurrence_key" text NOT NULL,
	"reason" text NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolution" text,
	"resolved_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attention_records_kind_ck" CHECK ("attention_records"."kind" IN ('work_card_blocked')),
	CONSTRAINT "attention_records_open_ck" CHECK (("attention_records"."resolved_at" IS NULL) = ("attention_records"."resolution" IS NULL AND "attention_records"."resolved_by" IS NULL)),
	CONSTRAINT "attention_records_resolution_ck" CHECK ("attention_records"."resolution" IS NULL OR "attention_records"."resolution" IN ('approved', 'dismissed', 'obeyed'))
);
--> statement-breakpoint
ALTER TABLE "attention_records" ADD CONSTRAINT "attention_records_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attention_records" ADD CONSTRAINT "attention_records_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "attention_records_uid_uq" ON "attention_records" USING btree ("record_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "attention_records_open_uq" ON "attention_records" USING btree ("org_id","site_id","kind","occurrence_key") WHERE "attention_records"."resolved_at" IS NULL;--> statement-breakpoint
CREATE INDEX "attention_records_org_open" ON "attention_records" USING btree ("org_id","resolved_at","id");