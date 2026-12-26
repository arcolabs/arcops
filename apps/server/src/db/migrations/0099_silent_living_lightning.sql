CREATE TABLE "employee_pauses" (
	"id" serial PRIMARY KEY NOT NULL,
	"uid" text DEFAULT 'epause_' || replace(gen_random_uuid()::text, '-', '') NOT NULL,
	"scope" text NOT NULL,
	"org_id" text,
	"site_id" integer,
	"reason" text NOT NULL,
	"paused_by" text NOT NULL,
	"paused_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cleared_at" timestamp with time zone,
	"cleared_by" text,
	CONSTRAINT "employee_pauses_scope_ck" CHECK ("employee_pauses"."scope" IN ('global', 'site')),
	CONSTRAINT "employee_pauses_scope_fields_ck" CHECK (("employee_pauses"."scope" = 'site' AND "employee_pauses"."org_id" IS NOT NULL AND "employee_pauses"."site_id" IS NOT NULL)
          OR ("employee_pauses"."scope" = 'global' AND "employee_pauses"."org_id" IS NULL AND "employee_pauses"."site_id" IS NULL)),
	CONSTRAINT "employee_pauses_reason_len_ck" CHECK (char_length("employee_pauses"."reason") BETWEEN 1 AND 300)
);
--> statement-breakpoint
ALTER TABLE "employee_pauses" ADD CONSTRAINT "employee_pauses_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_pauses" ADD CONSTRAINT "employee_pauses_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "employee_pauses_uid_uq" ON "employee_pauses" USING btree ("uid");--> statement-breakpoint
CREATE UNIQUE INDEX "employee_pauses_active_uq" ON "employee_pauses" USING btree (COALESCE("site_id", 0),"scope") WHERE "employee_pauses"."cleared_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_employee_pauses_site" ON "employee_pauses" USING btree ("site_id");