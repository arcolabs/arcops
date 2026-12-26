-- These indexes are created with IF NOT EXISTS so they no-op if already built
-- manually with CREATE INDEX CONCURRENTLY on prod (preferred for the large
-- sessions table — a plain CREATE INDEX here would lock writes during build).
CREATE INDEX IF NOT EXISTS "idx_sessions_site_visitor_started" ON "sessions" USING btree ("site_id","visitor_id","started_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_refunds_site_created" ON "stripe_refunds" USING btree ("site_id","created_at");
