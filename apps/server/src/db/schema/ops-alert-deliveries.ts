import { integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

import { sites } from './sites';

// V1 §10 ops alerting (slice S18, 2026-10-12): durable dedupe state for
// sendOpsAlert. The pre-S18 dedupe was an in-memory Map, so every deploy or
// restart re-alerted every still-open condition (four deploys on 2026-10-12 =
// four repetitions of the same open incidents). One row per dedupe key
// (`code|siteId`, the same key the old map used); sendOpsAlert reserves the
// slot atomically with INSERT ... ON CONFLICT ... WHERE last_sent_at is older
// than the 6 h window, so a deploy, a restart, or concurrent ticks cannot
// double-send and a still-open condition cannot be missed.
//
// last_status is informational only (ok / http_<status> / lark_code_<n> /
// transport_error); the dedupe decision reads last_sent_at alone. send_count
// counts completed sends: a reservation whose fetch throws is rewound and
// does not count.
export const opsAlertDeliveries = pgTable('ops_alert_deliveries', {
  dedupeKey: text('dedupe_key').primaryKey(),
  code: text('code').notNull(),
  siteId: integer('site_id').references(() => sites.id, { onDelete: 'cascade' }),
  lastSentAt: timestamp('last_sent_at', { withTimezone: true, mode: 'date' }).notNull(),
  lastStatus: text('last_status'),
  sendCount: integer('send_count').notNull().default(1),
});
