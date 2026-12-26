CREATE TABLE "translation_executor_nonces" (
	"nonce" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "translation_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"site_id" integer NOT NULL,
	"run_uid" text NOT NULL,
	"request_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"source_hash" text NOT NULL,
	"adapter_version" text NOT NULL,
	"snapshot" jsonb NOT NULL,
	"target_locales" jsonb NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"lease_token" text,
	"lease_until" timestamp with time zone,
	"blocked_reason" text,
	"usage_tokens" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "translation_jobs_status_ck" CHECK ("translation_jobs"."status" IN ('queued','running','blocked','completed','partial','failed','canceled')),
	CONSTRAINT "translation_jobs_usage_ck" CHECK ("translation_jobs"."usage_tokens" >= 0 AND "translation_jobs"."attempt" >= 0)
);
--> statement-breakpoint
CREATE TABLE "translation_results" (
	"id" text PRIMARY KEY NOT NULL,
	"job_id" text NOT NULL,
	"locale" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"lease_token" text,
	"lease_until" timestamp with time zone,
	"fields" jsonb,
	"diagnostics" jsonb,
	"error_code" text,
	"model" text,
	"provider_request_id" text,
	"usage_tokens" integer DEFAULT 0 NOT NULL,
	"usage_unknown" boolean DEFAULT false NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "translation_results_status_ck" CHECK ("translation_results"."status" IN ('queued','running','blocked','succeeded','failed','canceled')),
	CONSTRAINT "translation_results_usage_ck" CHECK ("translation_results"."usage_tokens" >= 0 AND "translation_results"."attempt" >= 0)
);
--> statement-breakpoint
ALTER TABLE "translation_jobs" ADD CONSTRAINT "translation_jobs_org_id_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organization"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "translation_jobs" ADD CONSTRAINT "translation_jobs_org_site_fk" FOREIGN KEY ("org_id","site_id") REFERENCES "public"."sites"("org_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "translation_results" ADD CONSTRAINT "translation_results_job_id_translation_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."translation_jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "translation_jobs_request_uq" ON "translation_jobs" USING btree ("org_id","site_id","request_key");--> statement-breakpoint
CREATE UNIQUE INDEX "translation_jobs_identity_uq" ON "translation_jobs" USING btree ("org_id","site_id","request_hash");--> statement-breakpoint
CREATE INDEX "translation_jobs_claim_idx" ON "translation_jobs" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "translation_results_job_locale_uq" ON "translation_results" USING btree ("job_id","locale");