ALTER TABLE "audit_logs" ADD COLUMN "org_id" text;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD COLUMN "api_key_id" text;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD COLUMN "scope" text;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD COLUMN "site_id" integer;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_audit_logs_org_site_created" ON "audit_logs" USING btree ("org_id","site_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_audit_logs_org_created" ON "audit_logs" USING btree ("org_id","created_at");