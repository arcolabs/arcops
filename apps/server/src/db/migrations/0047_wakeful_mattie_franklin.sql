ALTER TABLE "gsc_oauth_cleanups" DROP CONSTRAINT "gsc_oauth_cleanups_org_site_fk";
--> statement-breakpoint
ALTER TABLE "gsc_oauth_cleanups" DROP CONSTRAINT "gsc_oauth_cleanups_org_id_organization_id_fk";
--> statement-breakpoint
ALTER TABLE "gsc_oauth_cleanups" ADD CONSTRAINT "gsc_oauth_cleanups_site_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_oauth_cleanups" ADD CONSTRAINT "gsc_oauth_cleanups_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;