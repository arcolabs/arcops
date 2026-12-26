CREATE TABLE "site_learned_rules" (
	"id" serial PRIMARY KEY NOT NULL,
	"uid" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"text" text NOT NULL,
	"source" text NOT NULL,
	"source_work_card_id" integer,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "site_learned_rules_uid_unique" UNIQUE("uid"),
	CONSTRAINT "site_learned_rules_text_ck" CHECK (char_length("site_learned_rules"."text") BETWEEN 1 AND 300),
	CONSTRAINT "site_learned_rules_source_ck" CHECK ("site_learned_rules"."source" IN ('review_comment', 'rejection', 'manual', 'employee'))
);
--> statement-breakpoint
ALTER TABLE "site_learned_rules" ADD CONSTRAINT "site_learned_rules_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_learned_rules" ADD CONSTRAINT "site_learned_rules_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_learned_rules" ADD CONSTRAINT "site_learned_rules_source_work_card_id_growth_work_cards_id_fk" FOREIGN KEY ("source_work_card_id") REFERENCES "public"."growth_work_cards"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "site_learned_rules_site_active_idx" ON "site_learned_rules" USING btree ("site_id","deleted_at","created_at");