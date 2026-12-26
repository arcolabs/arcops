CREATE TABLE "email_receive_addresses" (
	"id" serial PRIMARY KEY NOT NULL,
	"address_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"channel_id" integer NOT NULL,
	"address" text NOT NULL,
	"local_part" text NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"desired_enabled" boolean DEFAULT true NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"provider_resource_json" jsonb,
	"last_health_check_at" timestamp with time zone,
	"last_health_status" text,
	"last_health_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "email_receive_addresses_status_ck" CHECK ("email_receive_addresses"."status" IN ('draft', 'pending_provider', 'active', 'error', 'disabled')),
	CONSTRAINT "email_receive_addresses_health_ck" CHECK ("email_receive_addresses"."last_health_status" IS NULL OR "email_receive_addresses"."last_health_status" IN ('ok', 'fail', 'unknown')),
	CONSTRAINT "email_receive_addresses_address_lower_ck" CHECK ("email_receive_addresses"."address" = lower("email_receive_addresses"."address")),
	CONSTRAINT "email_receive_addresses_local_lower_ck" CHECK ("email_receive_addresses"."local_part" = lower("email_receive_addresses"."local_part")),
	CONSTRAINT "email_receive_addresses_local_length_ck" CHECK (length("email_receive_addresses"."local_part") BETWEEN 1 AND 64),
	CONSTRAINT "email_receive_addresses_shape_ck" CHECK (length("email_receive_addresses"."address") BETWEEN 3 AND 320
      AND "email_receive_addresses"."address" LIKE '%@%'
      AND "email_receive_addresses"."address" NOT LIKE '%@%@%'
      AND split_part("email_receive_addresses"."address", '@', 1) = "email_receive_addresses"."local_part")
);
ALTER TABLE "email_receive_addresses" ADD CONSTRAINT "email_receive_addresses_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_receive_addresses" ADD CONSTRAINT "email_receive_addresses_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_site_channels" ADD CONSTRAINT "email_site_channels_org_site_id_uq" UNIQUE("org_id","site_id","id");--> statement-breakpoint
ALTER TABLE "email_receive_addresses" ADD CONSTRAINT "email_receive_addresses_org_site_channel_fk" FOREIGN KEY ("org_id","site_id","channel_id") REFERENCES "public"."email_site_channels"("org_id","site_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "email_receive_addresses_uid_uq" ON "email_receive_addresses" USING btree ("address_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "email_receive_addresses_org_address_uq" ON "email_receive_addresses" USING btree ("org_id",lower("address")) WHERE "email_receive_addresses"."status" <> 'disabled';--> statement-breakpoint
CREATE UNIQUE INDEX "email_receive_addresses_channel_primary_uq" ON "email_receive_addresses" USING btree ("channel_id") WHERE "email_receive_addresses"."is_primary";--> statement-breakpoint
CREATE INDEX "email_receive_addresses_channel_status" ON "email_receive_addresses" USING btree ("channel_id","status");--> statement-breakpoint
CREATE INDEX "email_receive_addresses_org_site" ON "email_receive_addresses" USING btree ("org_id","site_id");--> statement-breakpoint

--> statement-breakpoint
-- Backfill: every existing receive channel's address becomes the channel's
-- primary address in the new authoritative table. email_site_channels.address
-- stays as a compatibility projection (server-synced only); nothing is dropped
-- so the previous release remains rollback-safe.
-- Channel-only statuses that do not exist on addresses are mapped:
--   pending_dns (DNS readiness is channel-level) -> pending_provider
INSERT INTO "email_receive_addresses" (
  "address_uid",
  "org_id",
  "site_id",
  "channel_id",
  "address",
  "local_part",
  "is_primary",
  "desired_enabled",
  "status",
  "provider_resource_json",
  "created_at",
  "updated_at"
)
SELECT
  'ear_' || replace(gen_random_uuid()::text, '-', ''),
  c."org_id",
  c."site_id",
  c."id",
  c."address",
  split_part(c."address", '@', 1),
  true,
  CASE WHEN c."status" = 'disabled' THEN false ELSE true END,
  CASE WHEN c."status" = 'pending_dns' THEN 'pending_provider' ELSE c."status" END,
  NULL,
  c."created_at",
  c."updated_at"
FROM "email_site_channels" c
WHERE c."direction" = 'receive';
