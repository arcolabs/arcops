ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_action_ck";--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_actor_ck";--> statement-breakpoint
ALTER TABLE "audit_events" DROP CONSTRAINT "audit_events_site_id_sites_id_fk";
--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_action_ck" CHECK ("audit_events"."action" ~ '^[a-z][a-z0-9_]*([.][a-z][a-z0-9_]*)+$');--> statement-breakpoint
-- The actor names who decided, so a namespace alone is not an actor: `api_key`
-- names no key, and one string standing for every token that ever wrote is not
-- an audit record. Prefix-only admitted it (the pg suite caught this the first
-- time it ran against a database, 2026-09-15). The identity after the colon has
-- to exist - the same rule as `isAuditActorShape` in `lib/db/audit-events.ts`.
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_actor_ck" CHECK ("audit_events"."actor" ~ '^(user|employee|system|server|api_key):.+$');
--> statement-breakpoint
-- Append-only, with one exemption: a foreign-key cascade is not a mutation
-- attempt. When a site is deleted its ledger rows are NULLed by the new
-- `ON DELETE set null`, and when an organisation is deleted its rows go with
-- it; both arrive here as an UPDATE or DELETE issued from the RI trigger, i.e.
-- at trigger depth > 1. Without the exemption the FIRST ledger row makes the
-- product's own site-deletion route raise (`apps/server/src/routes/api/sites/$id.ts`
-- deletes the row for real), and the same cascade breaks the org teardown in
-- `src/tests/cross-tenant-setup.ts`. A direct write still raises: it runs at
-- depth 1, which is what the pg suite asserts. Rollback: re-create the function
-- without the depth test (this file's previous body) and revert the migration.
CREATE OR REPLACE FUNCTION "audit_events_reject_mutation"() RETURNS trigger AS $audit_events_reject_mutation$
BEGIN
	IF pg_trigger_depth() > 1 THEN
		RETURN COALESCE(NEW, OLD);
	END IF;
	RAISE EXCEPTION 'audit_events is append-only: % is not permitted', TG_OP;
END;
$audit_events_reject_mutation$ LANGUAGE plpgsql;
