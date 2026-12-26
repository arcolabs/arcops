CREATE TABLE "growth_work_card_milestones" (
	"id" serial PRIMARY KEY NOT NULL,
	"site_id" integer NOT NULL,
	"work_card_id" integer NOT NULL,
	"kind" text NOT NULL,
	"reached_at" timestamp with time zone,
	"last_checked_at" timestamp with time zone,
	"check_count" integer DEFAULT 0 NOT NULL,
	"last_result_json" jsonb,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "growth_work_card_milestones_kind_ck" CHECK ("growth_work_card_milestones"."kind" IN ('indexed', 'recrawled', 'first_impression', 'first_click'))
);
--> statement-breakpoint
ALTER TABLE "growth_work_card_events" DROP CONSTRAINT "growth_work_card_events_type_ck";--> statement-breakpoint
ALTER TABLE "growth_work_card_milestones" ADD CONSTRAINT "growth_work_card_milestones_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "growth_work_card_milestones" ADD CONSTRAINT "growth_work_card_milestones_site_card_fk" FOREIGN KEY ("site_id","work_card_id") REFERENCES "public"."growth_work_cards"("site_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "growth_work_card_milestones_card_kind_uq" ON "growth_work_card_milestones" USING btree ("work_card_id","kind");--> statement-breakpoint
CREATE INDEX "growth_work_card_milestones_site" ON "growth_work_card_milestones" USING btree ("site_id");--> statement-breakpoint
ALTER TABLE "growth_work_card_events" ADD CONSTRAINT "growth_work_card_events_type_ck" CHECK ("growth_work_card_events"."type" IN ('created', 'transition', 'evidence_updated', 'handoff_created', 'receipt_verified', 'pull_request_created', 'release_verified', 'rollback_verified', 'decision_recorded', 'milestone_reached'));