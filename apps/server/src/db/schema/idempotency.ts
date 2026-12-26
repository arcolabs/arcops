// Request-level idempotency for write verbs (C1 / KEH-116).
//
// Direct precedent: `stripe_webhook_events` (INSERT ... ON CONFLICT DO NOTHING
// + re-read status, see src/routes/api/stripe/webhook/$siteId.ts). Generalized
// here to any write verb that carries an `Idempotency-Key` header: reserve on
// first request, replay the stored first result on a duplicate key, 409 on
// key-reuse-with-different-body. The reserve/replay logic lives in
// `src/lib/idempotency.ts` (pure, testable); this file is the Drizzle shape.
//
// Scoped per site - every current write verb is a per-site route
// (`/api/sites/$id/...`), so `(site_id, key)` is unique and cross-site keys
// cannot collide. The C2-driven general write-verb rollout may widen the scope
// (org/token); a future `scope_key text` column generalizes without breaking
// this constraint.
import {
  pgTable,
  serial,
  integer,
  text,
  timestamp,
  jsonb,
  index,
  unique,
} from 'drizzle-orm/pg-core';
import { sites } from './sites';

export const idempotencyRecords = pgTable(
  'idempotency_records',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    key: text('key').notNull(), // the Idempotency-Key header value
    fingerprint: text('fingerprint').notNull(), // sha256(method + path + canonical payload + attachment hashes)
    status: text('status').notNull(), // 'in_progress' | 'done'
    responseStatus: integer('response_status'), // first result's HTTP status (replayed on dedup)
    responseBody: jsonb('response_body'), // first result's JSON body (replayed on dedup)
    createdByEmail: text('created_by_email'), // req.user.email, audit only
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
  },
  (t) => [
    unique('uq_idempotency_site_key').on(t.siteId, t.key),
    index('idx_idempotency_expires').on(t.expiresAt),
  ],
);
