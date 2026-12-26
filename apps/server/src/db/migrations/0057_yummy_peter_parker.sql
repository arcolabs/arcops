CREATE TABLE "employee_thread_read_states" (
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"thread_id" integer NOT NULL,
	"user_id" text NOT NULL,
	"last_read_entry_id" integer,
	"last_read_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "employee_thread_read_states_pk" PRIMARY KEY("thread_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "employee_thread_controls" (
	"id" serial PRIMARY KEY NOT NULL,
	"control_uid" text DEFAULT 'etc_' || replace(gen_random_uuid()::text, '-', '') NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"thread_id" integer NOT NULL,
	"type" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"payload_json" jsonb,
	"requested_by_type" text DEFAULT 'user' NOT NULL,
	"requested_by_user_id" text,
	"requested_by_ref" text,
	"acknowledged_by_run_id" integer,
	"rejection_code" text,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"acknowledged_at" timestamp with time zone,
	CONSTRAINT "employee_thread_controls_type_ck" CHECK ("employee_thread_controls"."type" IN ('steer', 'pause', 'resume', 'cancel')),
	CONSTRAINT "employee_thread_controls_status_ck" CHECK ("employee_thread_controls"."status" IN ('queued', 'accepted', 'rejected')),
	CONSTRAINT "employee_thread_controls_requested_by_ck" CHECK ("employee_thread_controls"."requested_by_type" IN ('user', 'runtime', 'system')),
	CONSTRAINT "employee_thread_controls_ack_ck" CHECK (("employee_thread_controls"."status" = 'queued' AND "employee_thread_controls"."acknowledged_at" IS NULL) OR ("employee_thread_controls"."status" IN ('accepted', 'rejected') AND "employee_thread_controls"."acknowledged_at" IS NOT NULL)),
	CONSTRAINT "employee_thread_controls_rejection_ck" CHECK (("employee_thread_controls"."status" = 'rejected') = ("employee_thread_controls"."rejection_code" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "growth_work_cards" ADD COLUMN "thread_id" integer;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "run_uid" text DEFAULT 'erun_' || replace(gen_random_uuid()::text, '-', '') NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "thread_id" integer;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "attempt" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "lease_owner" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "lease_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "last_heartbeat_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "checkpoint_json" jsonb;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "checkpointed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "sdk_session_ref" text;--> statement-breakpoint
ALTER TABLE "agent_conversations" ADD COLUMN "thread_uid" text DEFAULT 'eth_' || replace(gen_random_uuid()::text, '-', '') NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_conversations" ADD COLUMN "origin" text DEFAULT 'user' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_conversations" ADD COLUMN "lifecycle" text DEFAULT 'open' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_conversations" ADD COLUMN "meaningful_activity_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agent_conversations" ADD COLUMN "meaningful_activity_type" text;--> statement-breakpoint
ALTER TABLE "agent_conversations" ADD COLUMN "created_by_type" text DEFAULT 'user' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_conversations" ADD COLUMN "created_by_user_id" text;--> statement-breakpoint
ALTER TABLE "agent_conversations" ADD COLUMN "created_by_ref" text;--> statement-breakpoint
ALTER TABLE "agent_messages" ADD COLUMN "entry_uid" text DEFAULT 'ete_' || replace(gen_random_uuid()::text, '-', '') NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_messages" ADD COLUMN "kind" text DEFAULT 'message' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_messages" ADD COLUMN "visibility" text DEFAULT 'thread' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_messages" ADD COLUMN "meaningful" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_messages" ADD COLUMN "producer_type" text DEFAULT 'human' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_messages" ADD COLUMN "producer_ref" text;--> statement-breakpoint
UPDATE "agent_conversations"
SET
	"origin" = 'legacy_import',
	"created_by_type" = 'legacy',
	"created_by_ref" = 'pre-thread conversation';--> statement-breakpoint
UPDATE "agent_messages"
SET
	"kind" = CASE WHEN "role" = 'tool' THEN 'provider_activity' ELSE 'message' END,
	"visibility" = CASE WHEN "role" = 'tool' THEN 'internal' ELSE 'thread' END,
	"meaningful" = false,
	"producer_type" = 'legacy',
	"producer_ref" = 'pre-thread entry';--> statement-breakpoint
INSERT INTO "agent_conversations" (
	"thread_uid",
	"org_id",
	"site_id",
	"scope",
	"origin",
	"lifecycle",
	"title",
	"meaningful_activity_at",
	"meaningful_activity_type",
	"created_by_type",
	"created_by_ref",
	"last_message_at",
	"created_at"
)
SELECT
	'eth_' || md5('growth-work-card:' || card."work_card_uid"),
	site."org_id",
	card."site_id",
	'site',
	'runtime_discovered',
	CASE
		WHEN card."status" = 'canceled' THEN 'canceled'
		WHEN card."status" = 'done' THEN 'closed'
		ELSE 'open'
	END,
	card."title",
	card."updated_at",
	CASE
		WHEN card."status" IN ('backlog', 'human_review') THEN 'approval'
		WHEN card."status" = 'blocked' THEN 'blocker'
		WHEN card."status" = 'done' AND card."decision" IS NULL THEN 'decision'
		WHEN card."status" = 'done' THEN 'result'
		WHEN card."status" = 'observing' THEN 'progress'
		ELSE 'progress'
	END,
	'migration',
	'growth_work_card_backfill',
	card."updated_at",
	card."created_at"
FROM "growth_work_cards" card
JOIN "sites" site ON site."id" = card."site_id"
WHERE card."thread_id" IS NULL;--> statement-breakpoint
UPDATE "growth_work_cards" card
SET "thread_id" = thread."id"
FROM "agent_conversations" thread
WHERE card."thread_id" IS NULL
	AND thread."thread_uid" = 'eth_' || md5('growth-work-card:' || card."work_card_uid");--> statement-breakpoint
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM "growth_work_cards" WHERE "thread_id" IS NULL) THEN
		RAISE EXCEPTION 'employee_thread_backfill_incomplete';
	END IF;
END $$;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_org_site_id_uq" UNIQUE("org_id","site_id","id");--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_org_site_thread_id_uq" UNIQUE("org_id","site_id","thread_id","id");--> statement-breakpoint
ALTER TABLE "agent_conversations" ADD CONSTRAINT "agent_conversations_site_id_uq" UNIQUE("site_id","id");--> statement-breakpoint
ALTER TABLE "agent_conversations" ADD CONSTRAINT "agent_conversations_org_site_id_uq" UNIQUE("org_id","site_id","id");--> statement-breakpoint
ALTER TABLE "agent_messages" ADD CONSTRAINT "agent_messages_conversation_id_uq" UNIQUE("conversation_id","id");--> statement-breakpoint
ALTER TABLE "employee_thread_read_states" ADD CONSTRAINT "employee_thread_read_states_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_thread_read_states" ADD CONSTRAINT "employee_thread_read_states_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_thread_read_states" ADD CONSTRAINT "employee_thread_read_states_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_thread_read_states" ADD CONSTRAINT "employee_thread_read_states_thread_fk" FOREIGN KEY ("org_id","site_id","thread_id") REFERENCES "public"."agent_conversations"("org_id","site_id","id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "employee_thread_read_states" ADD CONSTRAINT "employee_thread_read_states_entry_fk" FOREIGN KEY ("thread_id","last_read_entry_id") REFERENCES "public"."agent_messages"("conversation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_thread_controls" ADD CONSTRAINT "employee_thread_controls_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_thread_controls" ADD CONSTRAINT "employee_thread_controls_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_thread_controls" ADD CONSTRAINT "employee_thread_controls_requested_by_user_id_user_id_fk" FOREIGN KEY ("requested_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_thread_controls" ADD CONSTRAINT "employee_thread_controls_thread_fk" FOREIGN KEY ("org_id","site_id","thread_id") REFERENCES "public"."agent_conversations"("org_id","site_id","id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "employee_thread_controls" ADD CONSTRAINT "employee_thread_controls_ack_run_fk" FOREIGN KEY ("org_id","site_id","thread_id","acknowledged_by_run_id") REFERENCES "public"."agent_runs"("org_id","site_id","thread_id","id") ON DELETE restrict ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "idx_employee_thread_read_states_user" ON "employee_thread_read_states" USING btree ("org_id","user_id","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "employee_thread_controls_uid_uq" ON "employee_thread_controls" USING btree ("control_uid");--> statement-breakpoint
CREATE INDEX "idx_employee_thread_controls_queue" ON "employee_thread_controls" USING btree ("org_id","status","requested_at");--> statement-breakpoint
CREATE INDEX "idx_employee_thread_controls_thread" ON "employee_thread_controls" USING btree ("thread_id","requested_at");--> statement-breakpoint
ALTER TABLE "growth_work_cards" ADD CONSTRAINT "growth_work_cards_site_thread_fk" FOREIGN KEY ("site_id","thread_id") REFERENCES "public"."agent_conversations"("site_id","id") ON DELETE restrict ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_thread_fk" FOREIGN KEY ("org_id","site_id","thread_id") REFERENCES "public"."agent_conversations"("org_id","site_id","id") ON DELETE restrict ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "agent_conversations" ADD CONSTRAINT "agent_conversations_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_conversations" ADD CONSTRAINT "agent_conversations_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE no action ON UPDATE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX "growth_work_cards_thread_id_uq" ON "growth_work_cards" USING btree ("thread_id") WHERE "growth_work_cards"."thread_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_runs_run_uid_uq" ON "agent_runs" USING btree ("run_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_runs_thread_attempt_uq" ON "agent_runs" USING btree ("thread_id","attempt") WHERE "agent_runs"."thread_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_agent_runs_thread" ON "agent_runs" USING btree ("thread_id","started_at");--> statement-breakpoint
CREATE INDEX "idx_agent_runs_lease" ON "agent_runs" USING btree ("status","lease_expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_conversations_thread_uid_uq" ON "agent_conversations" USING btree ("thread_uid");--> statement-breakpoint
CREATE INDEX "idx_agent_conversations_site_lifecycle_activity" ON "agent_conversations" USING btree ("site_id","lifecycle","meaningful_activity_at");--> statement-breakpoint
CREATE UNIQUE INDEX "agent_messages_entry_uid_uq" ON "agent_messages" USING btree ("entry_uid");--> statement-breakpoint
CREATE INDEX "idx_agent_messages_conversation_meaningful" ON "agent_messages" USING btree ("conversation_id","meaningful","id");--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_attempt_ck" CHECK ("agent_runs"."attempt" > 0);--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_thread_scope_ck" CHECK ("agent_runs"."thread_id" IS NULL OR ("agent_runs"."org_id" IS NOT NULL AND "agent_runs"."site_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_lease_ck" CHECK (("agent_runs"."lease_owner" IS NULL) = ("agent_runs"."lease_expires_at" IS NULL));--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_checkpoint_ck" CHECK (("agent_runs"."checkpoint_json" IS NULL) = ("agent_runs"."checkpointed_at" IS NULL));--> statement-breakpoint
ALTER TABLE "agent_conversations" ADD CONSTRAINT "agent_conversations_origin_ck" CHECK ("agent_conversations"."origin" IN ('user', 'runtime_discovered', 'legacy_import'));--> statement-breakpoint
ALTER TABLE "agent_conversations" ADD CONSTRAINT "agent_conversations_lifecycle_ck" CHECK ("agent_conversations"."lifecycle" IN ('open', 'paused', 'closed', 'canceled'));--> statement-breakpoint
ALTER TABLE "agent_conversations" ADD CONSTRAINT "agent_conversations_meaningful_activity_type_ck" CHECK ("agent_conversations"."meaningful_activity_type" IS NULL OR "agent_conversations"."meaningful_activity_type" IN ('message', 'progress', 'artifact', 'approval', 'blocker', 'decision', 'result'));--> statement-breakpoint
ALTER TABLE "agent_conversations" ADD CONSTRAINT "agent_conversations_created_by_type_ck" CHECK ("agent_conversations"."created_by_type" IN ('user', 'runtime', 'system', 'migration', 'legacy'));--> statement-breakpoint
ALTER TABLE "agent_conversations" ADD CONSTRAINT "agent_conversations_site_org_ck" CHECK ("agent_conversations"."site_id" IS NULL OR "agent_conversations"."org_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "agent_messages" ADD CONSTRAINT "agent_messages_kind_ck" CHECK ("agent_messages"."kind" IN ('message', 'progress', 'artifact', 'approval', 'blocker', 'decision', 'result', 'control_ack', 'provider_activity'));--> statement-breakpoint
ALTER TABLE "agent_messages" ADD CONSTRAINT "agent_messages_visibility_ck" CHECK ("agent_messages"."visibility" IN ('thread', 'internal'));--> statement-breakpoint
ALTER TABLE "agent_messages" ADD CONSTRAINT "agent_messages_producer_type_ck" CHECK ("agent_messages"."producer_type" IN ('human', 'runtime', 'system', 'migration', 'legacy'));--> statement-breakpoint
ALTER TABLE "agent_messages" ADD CONSTRAINT "agent_messages_provider_activity_ck" CHECK ("agent_messages"."kind" <> 'provider_activity' OR ("agent_messages"."visibility" = 'internal' AND "agent_messages"."meaningful" = false));
