CREATE TABLE "coding_handoffs" (
	"id" serial PRIMARY KEY NOT NULL,
	"handoff_uid" text NOT NULL,
	"site_id" integer NOT NULL,
	"work_card_id" integer NOT NULL,
	"bridge_type" text NOT NULL,
	"status" text DEFAULT 'created' NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"task_version" integer DEFAULT 1 NOT NULL,
	"task_json" jsonb NOT NULL,
	"receipt_json" jsonb,
	"failure_code" text,
	"failure_reason" text,
	"dispatched_at" timestamp with time zone,
	"accepted_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "coding_handoffs_status_ck" CHECK ("coding_handoffs"."status" IN ('created', 'dispatched', 'accepted', 'running', 'receipt_submitted', 'verified', 'failed', 'refused', 'timed_out', 'manual_handoff_required')),
	CONSTRAINT "coding_handoffs_attempt_ck" CHECK ("coding_handoffs"."attempt" > 0),
	CONSTRAINT "coding_handoffs_task_version_ck" CHECK ("coding_handoffs"."task_version" > 0)
);
--> statement-breakpoint
CREATE TABLE "growth_work_card_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"event_uid" text NOT NULL,
	"site_id" integer NOT NULL,
	"work_card_id" integer NOT NULL,
	"type" text NOT NULL,
	"from_status" text,
	"to_status" text,
	"actor" text NOT NULL,
	"reason" text,
	"payload_json" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_work_card_events_type_ck" CHECK ("growth_work_card_events"."type" IN ('created', 'transition', 'evidence_updated', 'handoff_created', 'receipt_verified', 'decision_recorded'))
);
--> statement-breakpoint
CREATE TABLE "growth_work_cards" (
	"id" serial PRIMARY KEY NOT NULL,
	"work_card_uid" text NOT NULL,
	"site_id" integer NOT NULL,
	"opportunity_id" integer NOT NULL,
	"title" text NOT NULL,
	"status" text DEFAULT 'backlog' NOT NULL,
	"change_kind" text NOT NULL,
	"page_url" text NOT NULL,
	"primary_query" text NOT NULL,
	"hypothesis" text NOT NULL,
	"primary_metric" text NOT NULL,
	"baseline_json" jsonb NOT NULL,
	"measurement_json" jsonb NOT NULL,
	"constraints_json" jsonb NOT NULL,
	"decision" text,
	"approved_at" timestamp with time zone,
	"observation_started_at" timestamp with time zone,
	"observation_ends_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_work_cards_site_id_uq" UNIQUE("site_id","id"),
	CONSTRAINT "growth_work_cards_status_ck" CHECK ("growth_work_cards"."status" IN ('backlog', 'ready', 'in_progress', 'human_review', 'observing', 'done', 'blocked', 'canceled')),
	CONSTRAINT "growth_work_cards_change_kind_ck" CHECK ("growth_work_cards"."change_kind" IN ('snippet_metadata')),
	CONSTRAINT "growth_work_cards_primary_metric_ck" CHECK ("growth_work_cards"."primary_metric" IN ('search_ctr')),
	CONSTRAINT "growth_work_cards_decision_ck" CHECK ("growth_work_cards"."decision" IS NULL OR "growth_work_cards"."decision" IN ('keep', 'iterate', 'revert', 'inconclusive')),
	CONSTRAINT "growth_work_cards_observation_window_ck" CHECK ("growth_work_cards"."observation_ends_at" IS NULL OR ("growth_work_cards"."observation_started_at" IS NOT NULL AND "growth_work_cards"."observation_started_at" < "growth_work_cards"."observation_ends_at"))
);
--> statement-breakpoint
CREATE TABLE "organic_opportunities" (
	"id" serial PRIMARY KEY NOT NULL,
	"opportunity_uid" text NOT NULL,
	"site_id" integer NOT NULL,
	"type" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"query" text NOT NULL,
	"page_url" text NOT NULL,
	"score" real NOT NULL,
	"confidence" text NOT NULL,
	"evidence_json" jsonb NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"detected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"selected_at" timestamp with time zone,
	"dismissed_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "organic_opportunities_site_id_uq" UNIQUE("site_id","id"),
	CONSTRAINT "organic_opportunities_type_ck" CHECK ("organic_opportunities"."type" IN ('search_ctr_gap')),
	CONSTRAINT "organic_opportunities_status_ck" CHECK ("organic_opportunities"."status" IN ('open', 'selected', 'dismissed', 'resolved')),
	CONSTRAINT "organic_opportunities_confidence_ck" CHECK ("organic_opportunities"."confidence" IN ('low', 'medium', 'high')),
	CONSTRAINT "organic_opportunities_score_ck" CHECK ("organic_opportunities"."score" >= 0)
);
--> statement-breakpoint
ALTER TABLE "coding_handoffs" ADD CONSTRAINT "coding_handoffs_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "coding_handoffs" ADD CONSTRAINT "coding_handoffs_site_card_fk" FOREIGN KEY ("site_id","work_card_id") REFERENCES "public"."growth_work_cards"("site_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_work_card_events" ADD CONSTRAINT "growth_work_card_events_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_work_card_events" ADD CONSTRAINT "growth_work_card_events_site_card_fk" FOREIGN KEY ("site_id","work_card_id") REFERENCES "public"."growth_work_cards"("site_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_work_cards" ADD CONSTRAINT "growth_work_cards_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_work_cards" ADD CONSTRAINT "growth_work_cards_site_opportunity_fk" FOREIGN KEY ("site_id","opportunity_id") REFERENCES "public"."organic_opportunities"("site_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "organic_opportunities" ADD CONSTRAINT "organic_opportunities_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "coding_handoffs_uid_uq" ON "coding_handoffs" USING btree ("handoff_uid");--> statement-breakpoint
CREATE INDEX "coding_handoffs_card_attempt" ON "coding_handoffs" USING btree ("work_card_id","attempt");--> statement-breakpoint
CREATE INDEX "coding_handoffs_site_status" ON "coding_handoffs" USING btree ("site_id","status","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "growth_work_card_events_uid_uq" ON "growth_work_card_events" USING btree ("event_uid");--> statement-breakpoint
CREATE INDEX "growth_work_card_events_card_created" ON "growth_work_card_events" USING btree ("work_card_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "growth_work_cards_uid_uq" ON "growth_work_cards" USING btree ("work_card_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "growth_work_cards_active_opportunity_uq" ON "growth_work_cards" USING btree ("site_id","opportunity_id") WHERE "growth_work_cards"."status" NOT IN ('done', 'canceled');--> statement-breakpoint
CREATE INDEX "growth_work_cards_site_status_updated" ON "growth_work_cards" USING btree ("site_id","status","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "organic_opportunities_uid_uq" ON "organic_opportunities" USING btree ("opportunity_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "organic_opportunities_active_dedupe_uq" ON "organic_opportunities" USING btree ("site_id","type","dedupe_key") WHERE "organic_opportunities"."status" IN ('open', 'selected');--> statement-breakpoint
CREATE INDEX "organic_opportunities_site_status_score" ON "organic_opportunities" USING btree ("site_id","status","score");