CREATE TABLE "approval_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"event_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"surface" text NOT NULL,
	"subject_uid" text NOT NULL,
	"phase" text NOT NULL,
	"decision" text,
	"actor" text NOT NULL,
	"metadata_json" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "approval_events_surface_ck" CHECK ("approval_events"."surface" IN ('calendar_item', 'work_execution', 'work_decision', 'publish_preview')),
	CONSTRAINT "approval_events_phase_ck" CHECK ("approval_events"."phase" IN ('presented', 'decided')),
	CONSTRAINT "approval_events_decision_ck" CHECK ("approval_events"."decision" IS NULL OR "approval_events"."decision" IN ('approved', 'rejected', 'edited_approved')),
	CONSTRAINT "approval_events_decision_phase_ck" CHECK (("approval_events"."phase" = 'decided') = ("approval_events"."decision" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "approval_events" ADD CONSTRAINT "approval_events_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "approval_events_site_surface_created" ON "approval_events" USING btree ("site_id","surface","created_at");--> statement-breakpoint
CREATE INDEX "approval_events_subject" ON "approval_events" USING btree ("surface","subject_uid","phase");