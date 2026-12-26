ALTER TABLE "site_git_sources" ADD COLUMN "runtime_approval_actor" text;--> statement-breakpoint
ALTER TABLE "site_git_sources" ADD COLUMN "runtime_approved_at" timestamp with time zone;