ALTER TABLE "stripe_refunds" ADD COLUMN "status" text;--> statement-breakpoint
-- Existing refund rows were all counted as deductions, i.e. effectively
-- succeeded. Backfill them so the new `status = 'succeeded'` revenue filter
-- preserves current net-revenue numbers. Dispute rows (kind = dispute_*) keep
-- status NULL — they're filtered by kind, not status.
UPDATE "stripe_refunds" SET "status" = 'succeeded' WHERE "kind" = 'refund' AND "status" IS NULL;
