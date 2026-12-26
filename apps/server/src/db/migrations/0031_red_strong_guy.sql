DROP INDEX "agent_events_idempotency_key_uq";--> statement-breakpoint
DROP INDEX "agent_events_source_external_uq";--> statement-breakpoint
DROP INDEX "site_knowledge_refs_file_path_uq";--> statement-breakpoint
ALTER TABLE "agent_events" ADD COLUMN "org_id" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "org_id" text;--> statement-breakpoint
ALTER TABLE "agent_sources" ADD COLUMN "org_id" text;--> statement-breakpoint
ALTER TABLE "issue_actions" ADD COLUMN "org_id" text;--> statement-breakpoint
ALTER TABLE "site_knowledge_refs" ADD COLUMN "org_id" text;--> statement-breakpoint
ALTER TABLE "agent_conversations" ADD COLUMN "org_id" text;--> statement-breakpoint
UPDATE "agent_sources" src
SET "org_id" = COALESCE(
  (SELECT s."org_id" FROM "sites" s WHERE s."id" = src."site_id"),
  (SELECT o."id" FROM "organization" o WHERE o."slug" = 'arco-labs' LIMIT 1)
);--> statement-breakpoint
UPDATE "agent_events" ev
SET "org_id" = COALESCE(
  (SELECT s."org_id" FROM "sites" s WHERE s."id" = ev."site_id"),
  (SELECT src."org_id" FROM "agent_sources" src WHERE src."id" = ev."source_id"),
  (SELECT o."id" FROM "organization" o WHERE o."slug" = 'arco-labs' LIMIT 1)
);--> statement-breakpoint
UPDATE "agent_runs" run
SET "org_id" = COALESCE(
  (SELECT s."org_id" FROM "sites" s WHERE s."id" = run."site_id"),
  (SELECT ev."org_id" FROM "agent_events" ev WHERE ev."id" = run."event_id"),
  (SELECT o."id" FROM "organization" o WHERE o."slug" = 'arco-labs' LIMIT 1)
);--> statement-breakpoint
UPDATE "issue_actions" act
SET "org_id" = COALESCE(
  (SELECT s."org_id" FROM "sites" s WHERE s."id" = act."site_id"),
  (SELECT s."org_id" FROM "inbox_threads" th JOIN "sites" s ON s."id" = th."site_id" WHERE th."id" = act."inbox_thread_id"),
  (SELECT s."org_id" FROM "site_context_nodes" node JOIN "sites" s ON s."id" = node."site_id" WHERE node."id" = act."context_node_id"),
  (SELECT run."org_id" FROM "agent_runs" run WHERE run."id" = act."created_by_run_id"),
  (SELECT o."id" FROM "organization" o WHERE o."slug" = 'arco-labs' LIMIT 1)
);--> statement-breakpoint
UPDATE "site_knowledge_refs" ref
SET "org_id" = COALESCE(
  (SELECT s."org_id" FROM "sites" s WHERE s."id" = ref."site_id"),
  (SELECT o."id" FROM "organization" o WHERE o."slug" = 'arco-labs' LIMIT 1)
);--> statement-breakpoint
UPDATE "agent_conversations" conv
SET "org_id" = COALESCE(
  (SELECT s."org_id" FROM "sites" s WHERE s."id" = conv."site_id"),
  (SELECT o."id" FROM "organization" o WHERE o."slug" = 'arco-labs' LIMIT 1)
);--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "agent_sources" src LEFT JOIN "sites" s ON s."id" = src."site_id"
    WHERE src."org_id" IS NULL OR (s."id" IS NOT NULL AND s."org_id" <> src."org_id")
  ) OR EXISTS (
    SELECT 1 FROM "agent_events" ev
    LEFT JOIN "sites" s ON s."id" = ev."site_id"
    LEFT JOIN "agent_sources" src ON src."id" = ev."source_id"
    WHERE ev."org_id" IS NULL
       OR (s."id" IS NOT NULL AND s."org_id" <> ev."org_id")
       OR (src."id" IS NOT NULL AND src."org_id" <> ev."org_id")
  ) OR EXISTS (
    SELECT 1 FROM "agent_runs" run
    LEFT JOIN "sites" s ON s."id" = run."site_id"
    LEFT JOIN "agent_events" ev ON ev."id" = run."event_id"
    WHERE run."org_id" IS NULL
       OR (s."id" IS NOT NULL AND s."org_id" <> run."org_id")
       OR (ev."id" IS NOT NULL AND ev."org_id" <> run."org_id")
  ) OR EXISTS (
    SELECT 1 FROM "issue_actions" act
    LEFT JOIN "sites" direct_site ON direct_site."id" = act."site_id"
    LEFT JOIN "inbox_threads" th ON th."id" = act."inbox_thread_id"
    LEFT JOIN "sites" thread_site ON thread_site."id" = th."site_id"
    LEFT JOIN "site_context_nodes" node ON node."id" = act."context_node_id"
    LEFT JOIN "sites" context_site ON context_site."id" = node."site_id"
    LEFT JOIN "agent_runs" run ON run."id" = act."created_by_run_id"
    WHERE act."org_id" IS NULL
       OR (direct_site."id" IS NOT NULL AND direct_site."org_id" <> act."org_id")
       OR (thread_site."id" IS NOT NULL AND thread_site."org_id" <> act."org_id")
       OR (context_site."id" IS NOT NULL AND context_site."org_id" <> act."org_id")
       OR (run."id" IS NOT NULL AND run."org_id" <> act."org_id")
  ) OR EXISTS (
    SELECT 1 FROM "site_knowledge_refs" ref LEFT JOIN "sites" s ON s."id" = ref."site_id"
    WHERE ref."org_id" IS NULL OR (s."id" IS NOT NULL AND s."org_id" <> ref."org_id")
  ) OR EXISTS (
    SELECT 1 FROM "agent_conversations" conv LEFT JOIN "sites" s ON s."id" = conv."site_id"
    WHERE conv."org_id" IS NULL OR (s."id" IS NOT NULL AND s."org_id" <> conv."org_id")
  ) THEN
    RAISE EXCEPTION 'agent tenant backfill failed: null or cross-org parent detected';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "agent_events" ADD CONSTRAINT "agent_events_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_sources" ADD CONSTRAINT "agent_sources_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_actions" ADD CONSTRAINT "issue_actions_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "site_knowledge_refs" ADD CONSTRAINT "site_knowledge_refs_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_conversations" ADD CONSTRAINT "agent_conversations_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_events_org_idempotency_key_uq" ON "agent_events" USING btree ("org_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_events_org_source_external_uq" ON "agent_events" USING btree ("org_id","source_type","external_id");--> statement-breakpoint
CREATE INDEX "idx_agent_events_org_status" ON "agent_events" USING btree ("org_id","status","received_at");--> statement-breakpoint
CREATE INDEX "idx_agent_runs_org_status" ON "agent_runs" USING btree ("org_id","status","started_at");--> statement-breakpoint
CREATE INDEX "idx_agent_sources_org_type" ON "agent_sources" USING btree ("org_id","type");--> statement-breakpoint
CREATE INDEX "idx_agent_actions_org_queue" ON "issue_actions" USING btree ("org_id","approval_state","execution_state","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "site_knowledge_refs_org_file_path_uq" ON "site_knowledge_refs" USING btree ("org_id","file_path");--> statement-breakpoint
CREATE INDEX "idx_site_knowledge_refs_org" ON "site_knowledge_refs" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX "idx_agent_conversations_org" ON "agent_conversations" USING btree ("org_id","last_message_at");
