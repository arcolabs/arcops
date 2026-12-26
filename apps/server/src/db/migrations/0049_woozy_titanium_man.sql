CREATE TABLE "posthog_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"source_id" integer NOT NULL,
	"event_uuid" text NOT NULL,
	"event_name" text NOT NULL,
	"status" text NOT NULL,
	"error_code" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	CONSTRAINT "posthog_events_status_ck" CHECK ("posthog_events"."status" IN ('processing', 'processed', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "posthog_sources" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"source_uid" text NOT NULL,
	"secret_ciphertext" text NOT NULL,
	"ciphertext_key_id" text,
	"credential_version" integer DEFAULT 1 NOT NULL,
	"event_allowlist" jsonb,
	"account_group_type" text,
	"status" text DEFAULT 'active' NOT NULL,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_received_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"last_error_at" timestamp with time zone,
	"last_error_code" text,
	"received_count" integer DEFAULT 0 NOT NULL,
	"processed_count" integer DEFAULT 0 NOT NULL,
	"error_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "posthog_sources_status_ck" CHECK ("posthog_sources"."status" IN ('active', 'disabled')),
	CONSTRAINT "posthog_sources_credential_version_ck" CHECK ("posthog_sources"."credential_version" >= 1),
	CONSTRAINT "posthog_sources_error_pair_ck" CHECK (("posthog_sources"."last_error_at" IS NULL) = ("posthog_sources"."last_error_code" IS NULL)),
	CONSTRAINT "posthog_sources_counters_ck" CHECK ("posthog_sources"."received_count" >= 0 AND "posthog_sources"."processed_count" >= 0 AND "posthog_sources"."error_count" >= 0 AND "posthog_sources"."processed_count" + "posthog_sources"."error_count" <= "posthog_sources"."received_count")
);
--> statement-breakpoint
ALTER TABLE "posthog_events" ADD CONSTRAINT "posthog_events_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posthog_events" ADD CONSTRAINT "posthog_events_source_id_posthog_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."posthog_sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "posthog_sources" ADD CONSTRAINT "posthog_sources_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "posthog_events_site_uuid_uq" ON "posthog_events" USING btree ("site_id","event_uuid");--> statement-breakpoint
CREATE INDEX "posthog_events_site_received" ON "posthog_events" USING btree ("site_id","received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "posthog_sources_site_uq" ON "posthog_sources" USING btree ("site_id");--> statement-breakpoint
CREATE UNIQUE INDEX "posthog_sources_uid_uq" ON "posthog_sources" USING btree ("source_uid");--> statement-breakpoint
CREATE INDEX "posthog_sources_status" ON "posthog_sources" USING btree ("status");