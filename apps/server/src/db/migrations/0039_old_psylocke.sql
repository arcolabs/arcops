ALTER TABLE "bing_submissions" DROP CONSTRAINT "bing_submissions_status_ck";--> statement-breakpoint
ALTER TABLE "indexnow_submissions" DROP CONSTRAINT "indexnow_submissions_status_ck";--> statement-breakpoint
ALTER TABLE "bing_submissions" DROP CONSTRAINT "bing_submissions_org_site_binding_fk";
--> statement-breakpoint
ALTER TABLE "bing_submissions" ADD COLUMN "attempt_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "bing_submissions" ADD COLUMN "claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "indexnow_submissions" ADD COLUMN "attempt_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "indexnow_submissions" ADD COLUMN "claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bing_site_bindings" ADD CONSTRAINT "bing_site_bindings_org_site_id_connection_uq" UNIQUE("org_id","site_id","id","connection_id");--> statement-breakpoint
ALTER TABLE "bing_submissions" ADD CONSTRAINT "bing_submissions_org_site_binding_fk" FOREIGN KEY ("org_id","site_id","binding_id","connection_id") REFERENCES "public"."bing_site_bindings"("org_id","site_id","id","connection_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bing_submissions" ADD CONSTRAINT "bing_submissions_attempt_count_ck" CHECK ("bing_submissions"."attempt_count" >= 0);--> statement-breakpoint
ALTER TABLE "bing_submissions" ADD CONSTRAINT "bing_submissions_status_ck" CHECK ("bing_submissions"."status" IN ('pending', 'dispatching', 'accepted', 'rejected', 'failed', 'retired'));--> statement-breakpoint
ALTER TABLE "indexnow_submissions" ADD CONSTRAINT "indexnow_submissions_attempt_count_ck" CHECK ("indexnow_submissions"."attempt_count" >= 0);--> statement-breakpoint
ALTER TABLE "indexnow_submissions" ADD CONSTRAINT "indexnow_submissions_status_ck" CHECK ("indexnow_submissions"."status" IN ('pending', 'dispatching', 'accepted', 'rejected', 'failed', 'retired'));
