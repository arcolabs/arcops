ALTER TABLE "sites" DROP CONSTRAINT "sites_domain_unique";--> statement-breakpoint
ALTER TABLE "sites" ADD CONSTRAINT "sites_org_domain_uq" UNIQUE("org_id","domain");