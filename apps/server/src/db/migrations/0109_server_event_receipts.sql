CREATE TABLE "server_event_receipts" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"idempotency_key" text NOT NULL,
	"fingerprint" text NOT NULL,
	"event_id" integer,
	"event_name" text NOT NULL,
	"attribution" text NOT NULL,
	"api_key_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "server_event_receipts_attribution_ck" CHECK ("server_event_receipts"."attribution" IN ('session', 'visitor', 'product_user', 'synthetic'))
);
--> statement-breakpoint
ALTER TABLE "server_event_receipts" ADD CONSTRAINT "server_event_receipts_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "server_event_receipts_site_key_uq" ON "server_event_receipts" USING btree ("site_id","idempotency_key");