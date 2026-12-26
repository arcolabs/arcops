import {
  pgTable,
  serial,
  bigserial,
  bigint,
  integer,
  text,
  timestamp,
  jsonb,
  index,
  uniqueIndex,
  check,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { sites } from './sites';
import { organization } from './auth';

// S8d Events & Webhooks subsystem — docs/design/s8d-events-webhooks.md §2.
// Three tables: an append-only domain event log, org-level delivery endpoints,
// and a per-(event × endpoint) delivery state machine. `notification`-type
// integrations deliberately do NOT go into `site_integrations` (P1 §1.4
// correction) — delivery destinations are naturally N-per-org.

// Append-only domain event log. payload_json is pruned (nulled) after 30 days
// by the nightly cleanup (stripe_webhook_events precedent); the row itself is
// retained for audit.
export const outboundEvents = pgTable(
  'outbound_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    // 'evt_' + base62 — the external id (also the consumer idempotency key).
    eventUid: text('event_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    // NULL for org-level events (e.g. integration.health).
    siteId: integer('site_id').references(() => sites.id, { onDelete: 'cascade' }),
    eventType: text('event_type').notNull(),
    payloadJson: jsonb('payload_json').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('outbound_events_event_uid_uq').on(t.eventUid),
    index('outbound_events_org_type_created').on(t.orgId, t.eventType, t.createdAt),
    index('outbound_events_site').on(t.siteId),
  ],
);

// Delivery destinations, N per org. `encrypted_config` is a single AES-GCM
// ciphertext of the transport-specific JSON config (zod-validated at read
// time, P1 §3.5 discipline). Never log the decrypted config.
export const notificationEndpoints = pgTable(
  'notification_endpoints',
  {
    id: serial('id').primaryKey(),
    // 'we_' + base62 — the external id.
    endpointUid: text('endpoint_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    transport: text('transport').notNull(), // webhook | lark | slack
    name: text('name').notNull(),
    encryptedConfig: text('encrypted_config').notNull(),
    ciphertextKeyId: text('ciphertext_key_id'),
    credentialVersion: integer('credential_version').notNull().default(1),
    // e.g. ['inbox.*', 'revenue.anomaly'] — family wildcards supported.
    enabledEvents: jsonb('enabled_events').notNull().$type<string[]>(),
    // NULL = all sites; otherwise an array of site_id.
    siteFilter: jsonb('site_filter').$type<number[]>(),
    status: text('status').notNull().default('active'), // active | disabled | auto_disabled
    // Circuit-breaker counter (consecutive fully-failed days); wired in 8d-2.
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('notification_endpoints_endpoint_uid_uq').on(t.endpointUid),
    index('notification_endpoints_org').on(t.orgId),
    check('notification_endpoints_credential_version_ck', sql`${t.credentialVersion} >= 1`),
  ],
);

// One row per (event × endpoint) — the delivery state machine the runner
// drives: pending | succeeded | failed | dead. Terminal rows are deleted
// after 90 days by the nightly cleanup.
export const eventDeliveries = pgTable(
  'event_deliveries',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    eventId: bigint('event_id', { mode: 'number' })
      .notNull()
      .references(() => outboundEvents.id, { onDelete: 'cascade' }),
    endpointId: integer('endpoint_id')
      .notNull()
      .references(() => notificationEndpoints.id, { onDelete: 'cascade' }),
    status: text('status').notNull().default('pending'), // pending | succeeded | failed | dead
    attemptCount: integer('attempt_count').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true, mode: 'date' }).notNull(),
    // Set by the runner on EVERY attempt (success or failure). The circuit
    // breaker's day window keys on this (not created_at): with the retry
    // sequence spanning ~3 days, a delivery created on day 1 keeps producing
    // attempts — and therefore failure signal — on days 2-3 (gate round-1
    // finding #2). NULL only for never-attempted rows; the breaker falls
    // back to created_at for those (pre-0023 backfill).
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true, mode: 'date' }),
    lastHttpStatus: integer('last_http_status'),
    lastError: text('last_error'),
    deliveredAt: timestamp('delivered_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('event_deliveries_event_endpoint_uq').on(t.eventId, t.endpointId),
    // The runner's claim path.
    index('event_deliveries_status_next_attempt').on(t.status, t.nextAttemptAt),
  ],
);
