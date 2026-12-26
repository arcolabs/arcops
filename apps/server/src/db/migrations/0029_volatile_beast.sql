CREATE TABLE "inbox_outbound_deliveries" (
	"id" serial PRIMARY KEY NOT NULL,
	"delivery_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"thread_id" integer NOT NULL,
	"message_id" integer NOT NULL,
	"provider" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"provider_message_id" text,
	"headers_json" jsonb,
	"last_error_code" text,
	"last_error" text,
	"accepted_by_email" text NOT NULL,
	"accepted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"failed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_outbound_deliveries_provider_ck" CHECK ("inbox_outbound_deliveries"."provider" IN ('resend', 'cloudflare_email')),
	CONSTRAINT "inbox_outbound_deliveries_status_ck" CHECK ("inbox_outbound_deliveries"."status" IN ('queued', 'sending', 'sent', 'failed', 'unknown')),
	CONSTRAINT "inbox_outbound_deliveries_attempt_count_ck" CHECK ("inbox_outbound_deliveries"."attempt_count" >= 0),
	CONSTRAINT "inbox_outbound_deliveries_lease_ck" CHECK (("inbox_outbound_deliveries"."status" = 'sending') = ("inbox_outbound_deliveries"."lease_token" IS NOT NULL AND "inbox_outbound_deliveries"."lease_expires_at" IS NOT NULL)),
	CONSTRAINT "inbox_outbound_deliveries_terminal_time_ck" CHECK (("inbox_outbound_deliveries"."status" != 'sent' OR "inbox_outbound_deliveries"."sent_at" IS NOT NULL)
      AND ("inbox_outbound_deliveries"."status" NOT IN ('failed', 'unknown') OR "inbox_outbound_deliveries"."failed_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "inbox_outbound_deliveries" ADD CONSTRAINT "inbox_outbound_deliveries_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_outbound_deliveries" ADD CONSTRAINT "inbox_outbound_deliveries_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_outbound_deliveries" ADD CONSTRAINT "inbox_outbound_deliveries_thread_id_inbox_threads_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."inbox_threads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inbox_outbound_deliveries" ADD CONSTRAINT "inbox_outbound_deliveries_message_id_inbox_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."inbox_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE FUNCTION public.enforce_inbox_outbound_delivery_parent() RETURNS trigger AS $$
BEGIN
	IF NOT EXISTS (
		SELECT 1
		FROM public.sites s
		JOIN public.inbox_threads t ON t.id = NEW.thread_id AND t.site_id = s.id
		JOIN public.inbox_messages m
			ON m.id = NEW.message_id
			AND m.thread_id = t.id
			AND m.site_id = s.id
			AND m.direction = 'outbound'
		WHERE s.id = NEW.site_id AND s.org_id = NEW.org_id
	) THEN
		RAISE EXCEPTION 'invalid inbox outbound delivery parent/tenant tuple'
			USING ERRCODE = 'check_violation';
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER inbox_outbound_deliveries_parent_ck
	BEFORE INSERT OR UPDATE OF org_id, site_id, thread_id, message_id
	ON public.inbox_outbound_deliveries
	FOR EACH ROW EXECUTE FUNCTION public.enforce_inbox_outbound_delivery_parent();--> statement-breakpoint
CREATE FUNCTION public.sync_inbox_outbound_delivery_org_on_site_move() RETURNS trigger AS $$
BEGIN
	UPDATE public.inbox_outbound_deliveries
	SET org_id = NEW.org_id, updated_at = now()
	WHERE site_id = NEW.id
		AND org_id IS DISTINCT FROM NEW.org_id
		AND status <> 'sending';

	IF EXISTS (
		SELECT 1
		FROM public.inbox_outbound_deliveries
		WHERE site_id = NEW.id
			AND org_id IS DISTINCT FROM NEW.org_id
	) THEN
		RAISE EXCEPTION 'inbox delivery is in progress; site move cannot continue'
			USING ERRCODE = 'check_violation',
				CONSTRAINT = 'inbox_outbound_deliveries_site_move_ck';
	END IF;
	RETURN NEW;
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER inbox_outbound_deliveries_site_move_sync
	AFTER UPDATE OF org_id ON public.sites
	FOR EACH ROW
	WHEN (OLD.org_id IS DISTINCT FROM NEW.org_id)
	EXECUTE FUNCTION public.sync_inbox_outbound_delivery_org_on_site_move();--> statement-breakpoint
CREATE UNIQUE INDEX "inbox_outbound_deliveries_uid_uq" ON "inbox_outbound_deliveries" USING btree ("delivery_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "inbox_outbound_deliveries_message_uq" ON "inbox_outbound_deliveries" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "inbox_outbound_deliveries_claim" ON "inbox_outbound_deliveries" USING btree ("status","available_at");--> statement-breakpoint
CREATE INDEX "inbox_outbound_deliveries_org_site" ON "inbox_outbound_deliveries" USING btree ("org_id","site_id","accepted_at");
