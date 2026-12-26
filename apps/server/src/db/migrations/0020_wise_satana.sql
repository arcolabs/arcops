CREATE TABLE "site_integrations" (
	"id" serial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer,
	"provider_type" text NOT NULL,
	"provider" text NOT NULL,
	"encrypted_config" text,
	"status" text DEFAULT 'active' NOT NULL,
	"last_health_check_at" timestamp with time zone,
	"last_health_status" text,
	"last_health_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "site_integrations_provider_type_chk" CHECK (provider_type IN ('email','payments','search_console','notification','traffic')),
	CONSTRAINT "site_integrations_org_level_only_notification_chk" CHECK (site_id IS NOT NULL OR provider_type = 'notification')
);
--> statement-breakpoint
ALTER TABLE "sites" ADD COLUMN "org_id" text;--> statement-breakpoint
ALTER TABLE "site_integrations" ADD CONSTRAINT "site_integrations_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_integrations" ADD CONSTRAINT "site_integrations_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "site_integrations_site_type_uq" ON "site_integrations" USING btree ("site_id","provider_type") WHERE site_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "site_integrations_org_type_uq" ON "site_integrations" USING btree ("org_id","provider_type") WHERE site_id IS NULL;--> statement-breakpoint
CREATE INDEX "site_integrations_site" ON "site_integrations" USING btree ("site_id");--> statement-breakpoint
CREATE INDEX "site_integrations_org" ON "site_integrations" USING btree ("org_id");--> statement-breakpoint
ALTER TABLE "sites" ADD CONSTRAINT "sites_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;