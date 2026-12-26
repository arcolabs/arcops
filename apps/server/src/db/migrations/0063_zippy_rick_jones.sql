CREATE TABLE "github_release_receipts" (
	"id" serial PRIMARY KEY NOT NULL,
	"release_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"work_card_id" integer NOT NULL,
	"pull_request_receipt_id" integer NOT NULL,
	"binding_version" integer NOT NULL,
	"repository_id" text NOT NULL,
	"repository_full_name" text NOT NULL,
	"base_branch" text NOT NULL,
	"pre_merge_base_sha" text,
	"change_commit_sha" text NOT NULL,
	"merge_commit_sha" text,
	"production_commit_sha" text,
	"rollback_commit_sha" text,
	"production_url" text NOT NULL,
	"commit_header" text NOT NULL,
	"status" text DEFAULT 'preparing' NOT NULL,
	"merge_attempt" integer DEFAULT 1 NOT NULL,
	"verification_attempt" integer DEFAULT 0 NOT NULL,
	"last_http_status" integer,
	"last_error" text,
	"created_by_user_id" text,
	"merged_at" timestamp with time zone,
	"verified_at" timestamp with time zone,
	"rolled_back_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_release_receipts_uid_len_ck" CHECK (length("github_release_receipts"."release_uid") BETWEEN 3 AND 120),
	CONSTRAINT "github_release_receipts_binding_version_ck" CHECK ("github_release_receipts"."binding_version" >= 1),
	CONSTRAINT "github_release_receipts_repository_id_len_ck" CHECK (length("github_release_receipts"."repository_id") BETWEEN 1 AND 32),
	CONSTRAINT "github_release_receipts_repository_name_len_ck" CHECK (length("github_release_receipts"."repository_full_name") BETWEEN 3 AND 201),
	CONSTRAINT "github_release_receipts_base_branch_len_ck" CHECK (length("github_release_receipts"."base_branch") BETWEEN 1 AND 200),
	CONSTRAINT "github_release_receipts_change_sha_ck" CHECK ("github_release_receipts"."change_commit_sha" ~ '^[a-f0-9]{40}$'),
	CONSTRAINT "github_release_receipts_pre_merge_sha_ck" CHECK ("github_release_receipts"."pre_merge_base_sha" IS NULL OR "github_release_receipts"."pre_merge_base_sha" ~ '^[a-f0-9]{40}$'),
	CONSTRAINT "github_release_receipts_merge_sha_ck" CHECK ("github_release_receipts"."merge_commit_sha" IS NULL OR "github_release_receipts"."merge_commit_sha" ~ '^[a-f0-9]{40}$'),
	CONSTRAINT "github_release_receipts_production_sha_ck" CHECK ("github_release_receipts"."production_commit_sha" IS NULL OR "github_release_receipts"."production_commit_sha" ~ '^[a-f0-9]{40}$'),
	CONSTRAINT "github_release_receipts_rollback_sha_ck" CHECK ("github_release_receipts"."rollback_commit_sha" IS NULL OR "github_release_receipts"."rollback_commit_sha" ~ '^[a-f0-9]{40}$'),
	CONSTRAINT "github_release_receipts_url_len_ck" CHECK (length("github_release_receipts"."production_url") BETWEEN 9 AND 2000),
	CONSTRAINT "github_release_receipts_header_ck" CHECK ("github_release_receipts"."commit_header" ~ '^[a-z0-9][a-z0-9-]{0,99}$'),
	CONSTRAINT "github_release_receipts_status_ck" CHECK ("github_release_receipts"."status" IN ('preparing', 'merged', 'verified', 'rolling_back', 'rolled_back', 'failed', 'rollback_failed')),
	CONSTRAINT "github_release_receipts_attempts_ck" CHECK ("github_release_receipts"."merge_attempt" > 0 AND "github_release_receipts"."verification_attempt" >= 0),
	CONSTRAINT "github_release_receipts_http_status_ck" CHECK ("github_release_receipts"."last_http_status" IS NULL OR ("github_release_receipts"."last_http_status" >= 100 AND "github_release_receipts"."last_http_status" <= 599)),
	CONSTRAINT "github_release_receipts_state_fields_ck" CHECK (
    ("github_release_receipts"."status" = 'preparing' OR ("github_release_receipts"."pre_merge_base_sha" IS NOT NULL AND "github_release_receipts"."merge_commit_sha" IS NOT NULL))
    AND ("github_release_receipts"."status" <> 'verified' OR ("github_release_receipts"."production_commit_sha" = "github_release_receipts"."merge_commit_sha" AND "github_release_receipts"."verified_at" IS NOT NULL))
    AND ("github_release_receipts"."status" <> 'rolled_back' OR ("github_release_receipts"."rollback_commit_sha" IS NOT NULL AND "github_release_receipts"."production_commit_sha" = "github_release_receipts"."rollback_commit_sha" AND "github_release_receipts"."rolled_back_at" IS NOT NULL))
  )
);
--> statement-breakpoint
ALTER TABLE "growth_work_card_events" DROP CONSTRAINT "growth_work_card_events_type_ck";--> statement-breakpoint
ALTER TABLE "site_git_sources" ADD COLUMN "release_contract" jsonb;--> statement-breakpoint
ALTER TABLE "github_release_receipts" ADD CONSTRAINT "github_release_receipts_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_release_receipts" ADD CONSTRAINT "github_release_receipts_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_release_receipts" ADD CONSTRAINT "github_release_receipts_site_card_fk" FOREIGN KEY ("site_id","work_card_id") REFERENCES "public"."growth_work_cards"("site_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_release_receipts" ADD CONSTRAINT "github_release_receipts_pr_fk" FOREIGN KEY ("pull_request_receipt_id") REFERENCES "public"."github_pull_request_receipts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "github_release_receipts_uid_uq" ON "github_release_receipts" USING btree ("release_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "github_release_receipts_pr_uq" ON "github_release_receipts" USING btree ("pull_request_receipt_id");--> statement-breakpoint
CREATE UNIQUE INDEX "github_release_receipts_site_id_uq" ON "github_release_receipts" USING btree ("site_id","id");--> statement-breakpoint
CREATE INDEX "github_release_receipts_site_status_idx" ON "github_release_receipts" USING btree ("site_id","status","updated_at");--> statement-breakpoint
ALTER TABLE "site_git_sources" ADD CONSTRAINT "site_git_sources_release_contract_object_ck" CHECK ("site_git_sources"."release_contract" IS NULL OR jsonb_typeof("site_git_sources"."release_contract") = 'object');--> statement-breakpoint
ALTER TABLE "growth_work_card_events" ADD CONSTRAINT "growth_work_card_events_type_ck" CHECK ("growth_work_card_events"."type" IN ('created', 'transition', 'evidence_updated', 'handoff_created', 'receipt_verified', 'pull_request_created', 'release_verified', 'rollback_verified', 'decision_recorded'));