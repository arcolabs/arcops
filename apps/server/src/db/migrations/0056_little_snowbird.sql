ALTER TABLE "coding_handoffs" ADD CONSTRAINT "coding_handoffs_site_id_uq" UNIQUE("site_id","id");--> statement-breakpoint
CREATE TABLE "github_pull_request_receipts" (
	"id" serial PRIMARY KEY NOT NULL,
	"request_uid" text NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"work_card_id" integer NOT NULL,
	"handoff_id" integer NOT NULL,
	"binding_version" integer NOT NULL,
	"repository_id" text NOT NULL,
	"repository_full_name" text NOT NULL,
	"base_branch" text NOT NULL,
	"head_branch" text NOT NULL,
	"patch_sha256" text NOT NULL,
	"status" text DEFAULT 'creating' NOT NULL,
	"attempt" integer DEFAULT 1 NOT NULL,
	"commit_sha" text,
	"pull_request_number" integer,
	"pull_request_url" text,
	"last_error" text,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_pull_request_receipts_request_uid_len_ck" CHECK (length("github_pull_request_receipts"."request_uid") BETWEEN 3 AND 120),
	CONSTRAINT "github_pull_request_receipts_binding_version_ck" CHECK ("github_pull_request_receipts"."binding_version" >= 1),
	CONSTRAINT "github_pull_request_receipts_repository_id_len_ck" CHECK (length("github_pull_request_receipts"."repository_id") BETWEEN 1 AND 32),
	CONSTRAINT "github_pull_request_receipts_repository_name_len_ck" CHECK (length("github_pull_request_receipts"."repository_full_name") BETWEEN 3 AND 201),
	CONSTRAINT "github_pull_request_receipts_base_branch_len_ck" CHECK (length("github_pull_request_receipts"."base_branch") BETWEEN 1 AND 200),
	CONSTRAINT "github_pull_request_receipts_head_branch_len_ck" CHECK (length("github_pull_request_receipts"."head_branch") BETWEEN 3 AND 200),
	CONSTRAINT "github_pull_request_receipts_patch_sha_ck" CHECK ("github_pull_request_receipts"."patch_sha256" ~ '^[a-f0-9]{64}$'),
	CONSTRAINT "github_pull_request_receipts_status_ck" CHECK ("github_pull_request_receipts"."status" IN ('creating', 'open', 'closed', 'merged', 'failed')),
	CONSTRAINT "github_pull_request_receipts_attempt_ck" CHECK ("github_pull_request_receipts"."attempt" > 0),
	CONSTRAINT "github_pull_request_receipts_commit_sha_ck" CHECK ("github_pull_request_receipts"."commit_sha" IS NULL OR "github_pull_request_receipts"."commit_sha" ~ '^[a-f0-9]{40}$'),
	CONSTRAINT "github_pull_request_receipts_pr_number_ck" CHECK ("github_pull_request_receipts"."pull_request_number" IS NULL OR "github_pull_request_receipts"."pull_request_number" > 0),
	CONSTRAINT "github_pull_request_receipts_terminal_fields_ck" CHECK (
    "github_pull_request_receipts"."status" IN ('creating', 'failed') OR (
      "github_pull_request_receipts"."commit_sha" IS NOT NULL
      AND "github_pull_request_receipts"."pull_request_number" IS NOT NULL
      AND "github_pull_request_receipts"."pull_request_url" IS NOT NULL
    )
  )
);
--> statement-breakpoint
ALTER TABLE "growth_work_card_events" DROP CONSTRAINT "growth_work_card_events_type_ck";--> statement-breakpoint
ALTER TABLE "github_pull_request_receipts" ADD CONSTRAINT "github_pull_request_receipts_created_by_user_id_user_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_pull_request_receipts" ADD CONSTRAINT "github_pull_request_receipts_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_pull_request_receipts" ADD CONSTRAINT "github_pull_request_receipts_site_card_fk" FOREIGN KEY ("site_id","work_card_id") REFERENCES "public"."growth_work_cards"("site_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_pull_request_receipts" ADD CONSTRAINT "github_pull_request_receipts_site_handoff_fk" FOREIGN KEY ("site_id","handoff_id") REFERENCES "public"."coding_handoffs"("site_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "github_pull_request_receipts_uid_uq" ON "github_pull_request_receipts" USING btree ("request_uid");--> statement-breakpoint
CREATE UNIQUE INDEX "github_pull_request_receipts_handoff_uq" ON "github_pull_request_receipts" USING btree ("handoff_id");--> statement-breakpoint
CREATE INDEX "github_pull_request_receipts_site_status_idx" ON "github_pull_request_receipts" USING btree ("site_id","status","updated_at");--> statement-breakpoint
ALTER TABLE "growth_work_card_events" ADD CONSTRAINT "growth_work_card_events_type_ck" CHECK ("growth_work_card_events"."type" IN ('created', 'transition', 'evidence_updated', 'handoff_created', 'receipt_verified', 'pull_request_created', 'decision_recorded'));
