ALTER TABLE "github_release_receipts" ALTER COLUMN "commit_header" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "github_release_receipts" ADD COLUMN "readback_mode" text;--> statement-breakpoint
ALTER TABLE "github_release_receipts" ADD COLUMN "readback_page_url" text;--> statement-breakpoint
ALTER TABLE "github_release_receipts" ADD COLUMN "content_assertions" jsonb;--> statement-breakpoint
ALTER TABLE "github_release_receipts" ADD COLUMN "pre_merge_page_sha256" text;
