CREATE UNIQUE INDEX "stripe_webhook_events_site_event_uq" ON "stripe_webhook_events" USING btree ("site_id","stripe_event_id");--> statement-breakpoint
ALTER TABLE "stripe_webhook_events" DROP CONSTRAINT "stripe_webhook_events_stripe_event_id_unique";--> statement-breakpoint
ALTER TABLE "sites" ALTER COLUMN "org_id" SET NOT NULL;
