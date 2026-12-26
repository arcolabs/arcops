CREATE TABLE "audit_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"event_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"payload_json" jsonb,
	"idempotency_key" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audit_events_action_ck" CHECK ("audit_events"."action" IN ('attention_record.opened', 'attention_record.resolved', 'work_card.blocked')),
	CONSTRAINT "audit_events_actor_ck" CHECK (split_part("audit_events"."actor", ':', 1) IN ('user', 'employee', 'system', 'server'))
);
--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "audit_events_uid_uq" ON "audit_events" USING btree ("event_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "audit_events_idempotency_uq" ON "audit_events" USING btree ("org_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "audit_events_org_occurred" ON "audit_events" USING btree ("org_id","occurred_at","id");--> statement-breakpoint
-- Append-only enforcement: audit_events has no update or delete API, and this
-- trigger makes "no code path mutates a row" a database-level invariant so a
-- stray SQL session cannot rewrite history either. Rollback: code revert
-- stops all writes; dropping the table removes the trigger with it.
CREATE OR REPLACE FUNCTION "audit_events_reject_mutation"() RETURNS trigger AS $audit_events_reject_mutation$
BEGIN
	RAISE EXCEPTION 'audit_events is append-only: % is not permitted', TG_OP;
END;
$audit_events_reject_mutation$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER "audit_events_append_only" BEFORE UPDATE OR DELETE ON "audit_events" FOR EACH ROW EXECUTE FUNCTION "audit_events_reject_mutation"();
