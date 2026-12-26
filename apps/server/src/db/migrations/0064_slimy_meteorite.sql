ALTER TABLE "coding_handoffs" ADD COLUMN "dispatch_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "coding_handoffs" ADD COLUMN "dispatch_lease_owner" text;--> statement-breakpoint
ALTER TABLE "coding_handoffs" ADD COLUMN "dispatch_lease_token_hash" text;--> statement-breakpoint
ALTER TABLE "coding_handoffs" ADD COLUMN "dispatch_lease_expires_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "coding_handoffs_dispatch_queue" ON "coding_handoffs" USING btree ("status","dispatch_lease_expires_at","created_at");--> statement-breakpoint
ALTER TABLE "coding_handoffs" ADD CONSTRAINT "coding_handoffs_dispatch_attempts_ck" CHECK ("coding_handoffs"."dispatch_attempts" >= 0);--> statement-breakpoint
ALTER TABLE "coding_handoffs" ADD CONSTRAINT "coding_handoffs_dispatch_lease_ck" CHECK (
    ("coding_handoffs"."dispatch_lease_owner" IS NULL) = ("coding_handoffs"."dispatch_lease_token_hash" IS NULL)
    AND ("coding_handoffs"."dispatch_lease_owner" IS NULL) = ("coding_handoffs"."dispatch_lease_expires_at" IS NULL)
  );