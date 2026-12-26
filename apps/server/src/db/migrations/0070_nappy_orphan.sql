ALTER TABLE "stripe_charges" DROP CONSTRAINT "stripe_charges_stripe_charge_id_unique";--> statement-breakpoint
ALTER TABLE "stripe_invoices" DROP CONSTRAINT "stripe_invoices_stripe_invoice_id_unique";--> statement-breakpoint
ALTER TABLE "stripe_refunds" DROP CONSTRAINT "stripe_refunds_stripe_refund_id_unique";--> statement-breakpoint
ALTER TABLE "stripe_subscriptions" DROP CONSTRAINT "stripe_subscriptions_stripe_subscription_id_unique";--> statement-breakpoint
CREATE UNIQUE INDEX "stripe_charges_site_charge_uq" ON "stripe_charges" USING btree ("site_id","stripe_charge_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stripe_invoices_site_invoice_uq" ON "stripe_invoices" USING btree ("site_id","stripe_invoice_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stripe_refunds_site_refund_uq" ON "stripe_refunds" USING btree ("site_id","stripe_refund_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stripe_subscriptions_site_subscription_uq" ON "stripe_subscriptions" USING btree ("site_id","stripe_subscription_id");