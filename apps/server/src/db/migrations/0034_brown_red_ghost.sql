CREATE TABLE "gsc_workspace_connections" (
	"id" serial PRIMARY KEY NOT NULL,
	"connection_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"google_email" text,
	"encrypted_refresh_token" text,
	"authorization_version" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_health_check_at" timestamp with time zone,
	"last_health_status" text,
	"last_health_error" text,
	"created_by_user_id" text,
	"disconnected_at" timestamp with time zone,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gsc_workspace_connections_status_ck" CHECK ("gsc_workspace_connections"."status" IN ('active', 'reconnect_required', 'error', 'disconnected')),
	CONSTRAINT "gsc_workspace_connections_health_ck" CHECK ("gsc_workspace_connections"."last_health_status" IS NULL OR "gsc_workspace_connections"."last_health_status" IN ('ok', 'fail', 'unknown')),
	CONSTRAINT "gsc_workspace_connections_active_credentials_ck" CHECK ("gsc_workspace_connections"."status" <> 'active' OR "gsc_workspace_connections"."encrypted_refresh_token" IS NOT NULL),
	CONSTRAINT "gsc_workspace_connections_authorization_version_ck" CHECK ("gsc_workspace_connections"."authorization_version" >= 1)
);
--> statement-breakpoint
ALTER TABLE "gsc_site_links" ADD COLUMN "org_id" text;--> statement-breakpoint
ALTER TABLE "gsc_site_links" ADD COLUMN "workspace_connection_id" integer;--> statement-breakpoint
ALTER TABLE "gsc_site_links" ADD COLUMN "binding_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "gsc_site_links" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
UPDATE "gsc_site_links" AS links
SET "org_id" = sites."org_id"
FROM "sites"
WHERE sites."id" = links."site_id";--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "gsc_site_links" WHERE "org_id" IS NULL) THEN
    RAISE EXCEPTION 'gsc_site_links org_id backfill left rows without a site owner';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "gsc_site_links" ALTER COLUMN "org_id" SET NOT NULL;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "gsc_site_links_fill_org"() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW."org_id" IS NULL THEN
    SELECT "org_id" INTO NEW."org_id" FROM "sites" WHERE "id" = NEW."site_id";
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "gsc_site_links_fill_org_trigger"
BEFORE INSERT OR UPDATE ON "gsc_site_links"
FOR EACH ROW EXECUTE FUNCTION "gsc_site_links_fill_org"();--> statement-breakpoint
ALTER TABLE "gsc_workspace_connections" ADD CONSTRAINT "gsc_workspace_connections_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_workspace_connections" ADD CONSTRAINT "gsc_workspace_connections_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "gsc_workspace_connections_uid_uq" ON "gsc_workspace_connections" USING btree ("connection_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "gsc_workspace_connections_org_uq" ON "gsc_workspace_connections" USING btree ("org_id");--> statement-breakpoint
CREATE UNIQUE INDEX "gsc_workspace_connections_org_id_uq" ON "gsc_workspace_connections" USING btree ("org_id","id");--> statement-breakpoint
CREATE INDEX "gsc_workspace_connections_org_status" ON "gsc_workspace_connections" USING btree ("org_id","status");--> statement-breakpoint
ALTER TABLE "gsc_site_links" ADD CONSTRAINT "gsc_site_links_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gsc_site_links" ADD CONSTRAINT "gsc_site_links_org_connection_fk" FOREIGN KEY ("org_id","workspace_connection_id") REFERENCES "public"."gsc_workspace_connections"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "gsc_site_links_org_connection" ON "gsc_site_links" USING btree ("org_id","workspace_connection_id");--> statement-breakpoint
ALTER TABLE "gsc_site_links" ADD CONSTRAINT "gsc_site_links_binding_version_ck" CHECK ("gsc_site_links"."binding_version" >= 1);
