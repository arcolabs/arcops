ALTER TABLE "stripe_charges" ADD COLUMN "ownership_id" integer;--> statement-breakpoint
ALTER TABLE "stripe_customers" ADD COLUMN "ownership_id" integer;--> statement-breakpoint
ALTER TABLE "stripe_invoices" ADD COLUMN "ownership_id" integer;--> statement-breakpoint
ALTER TABLE "stripe_refunds" ADD COLUMN "ownership_id" integer;--> statement-breakpoint
ALTER TABLE "stripe_subscriptions" ADD COLUMN "ownership_id" integer;--> statement-breakpoint
ALTER TABLE "stripe_webhook_events" ADD COLUMN "ownership_id" integer;--> statement-breakpoint
ALTER TABLE "stripe_site_bindings" ADD COLUMN "role" text DEFAULT 'primary' NOT NULL;--> statement-breakpoint
ALTER TABLE "stripe_charges" ADD CONSTRAINT "stripe_charges_ownership_id_stripe_account_ownership_id_fk" FOREIGN KEY ("ownership_id") REFERENCES "public"."stripe_account_ownership"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_customers" ADD CONSTRAINT "stripe_customers_ownership_id_stripe_account_ownership_id_fk" FOREIGN KEY ("ownership_id") REFERENCES "public"."stripe_account_ownership"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_invoices" ADD CONSTRAINT "stripe_invoices_ownership_id_stripe_account_ownership_id_fk" FOREIGN KEY ("ownership_id") REFERENCES "public"."stripe_account_ownership"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_refunds" ADD CONSTRAINT "stripe_refunds_ownership_id_stripe_account_ownership_id_fk" FOREIGN KEY ("ownership_id") REFERENCES "public"."stripe_account_ownership"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_subscriptions" ADD CONSTRAINT "stripe_subscriptions_ownership_id_stripe_account_ownership_id_fk" FOREIGN KEY ("ownership_id") REFERENCES "public"."stripe_account_ownership"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "stripe_webhook_events" ADD CONSTRAINT "stripe_webhook_events_ownership_id_stripe_account_ownership_id_fk" FOREIGN KEY ("ownership_id") REFERENCES "public"."stripe_account_ownership"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_stripe_charges_site_ownership" ON "stripe_charges" USING btree ("site_id","ownership_id");--> statement-breakpoint
CREATE INDEX "idx_stripe_customers_site_ownership" ON "stripe_customers" USING btree ("site_id","ownership_id");--> statement-breakpoint
CREATE INDEX "idx_stripe_invoices_site_ownership" ON "stripe_invoices" USING btree ("site_id","ownership_id");--> statement-breakpoint
CREATE INDEX "idx_stripe_refunds_site_ownership" ON "stripe_refunds" USING btree ("site_id","ownership_id");--> statement-breakpoint
CREATE INDEX "idx_stripe_subscriptions_site_ownership" ON "stripe_subscriptions" USING btree ("site_id","ownership_id");--> statement-breakpoint
CREATE INDEX "idx_stripe_webhook_events_site_ownership" ON "stripe_webhook_events" USING btree ("site_id","ownership_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stripe_site_bindings_active_site_ownership_uq" ON "stripe_site_bindings" USING btree ("site_id","ownership_id") WHERE "stripe_site_bindings"."status" = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "stripe_site_bindings_active_primary_site_uq" ON "stripe_site_bindings" USING btree ("site_id") WHERE "stripe_site_bindings"."status" = 'active' AND "stripe_site_bindings"."role" = 'primary';--> statement-breakpoint
DROP INDEX IF EXISTS "stripe_site_bindings_active_site_uq";--> statement-breakpoint
ALTER TABLE "stripe_site_bindings" ADD CONSTRAINT "stripe_site_bindings_role_ck" CHECK ("stripe_site_bindings"."role" IN ('primary', 'secondary_drain'));