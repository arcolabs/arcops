import { sql } from 'drizzle-orm';
import { pgTable, serial, integer, text, timestamp, uniqueIndex, check } from 'drizzle-orm/pg-core';
import { sites } from './sites';

// Durable idempotency ledger for token-authenticated server events
// (POST /api/sites/:id/events). One row per (site, idempotency_key), written in
// the same transaction as the events row it guards, so a Stripe redelivery,
// a retry after a timeout, or a process restart can never record the same
// conversion twice. Unlike idempotency_records (24 h request replay window),
// these rows are never reaped: a key stays spent for the life of the site.
//
// posthog_events precedent: a dedicated per-source receipt table instead of a
// unique index on the (large, hot) events table, so the migration adds no
// index build on events.
export const serverEventReceipts = pgTable(
  'server_event_receipts',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    idempotencyKey: text('idempotency_key').notNull(),
    // sha256 of the canonical event input; a reused key with a different
    // payload is a client bug and is rejected (409), never silently merged.
    fingerprint: text('fingerprint').notNull(),
    // events.id of the recorded fact. Plain integer (posthog_events precedent):
    // the receipt must outlive any future events retention purge so a late
    // redelivery still deduplicates.
    eventId: integer('event_id'),
    eventName: text('event_name').notNull(),
    // How the event was stitched: 'session' | 'visitor' | 'product_user' | 'synthetic'.
    attribution: text('attribution').notNull(),
    // Audit attribution only (api_tokens.id or Better Auth apikey.id).
    apiKeyId: text('api_key_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('server_event_receipts_site_key_uq').on(t.siteId, t.idempotencyKey),
    check(
      'server_event_receipts_attribution_ck',
      sql`${t.attribution} IN ('session', 'visitor', 'product_user', 'synthetic')`,
    ),
  ],
);
