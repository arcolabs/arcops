import { sql } from 'drizzle-orm';
import {
  pgTable,
  serial,
  integer,
  text,
  timestamp,
  jsonb,
  index,
  uniqueIndex,
  check,
} from 'drizzle-orm/pg-core';
import { sites } from './sites';

// PostHog realtime webhook source (KEH-384). One source per site in V1. The
// bearer secret is server truth: stored as AES-GCM ciphertext like Stripe
// credentials, never logged, returned in plaintext exactly once at
// create/rotate. Person/group properties flowing through this source are
// analytics traits only — they never authenticate anything.
export const posthogSources = pgTable(
  'posthog_sources',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    // Public, unguessable path segment of /api/posthog/webhook/<source_uid>.
    // Not a credential — the bearer secret is the credential.
    sourceUid: text('source_uid').notNull(),
    secretCiphertext: text('secret_ciphertext').notNull(),
    ciphertextKeyId: text('ciphertext_key_id'),
    credentialVersion: integer('credential_version').notNull().default(1),
    // NULL = accept every custom event name; `$`-prefixed PostHog system events
    // are always rejected by the ingest boundary. Otherwise exact-match only.
    eventAllowlist: jsonb('event_allowlist').$type<string[]>(),
    // Configured PostHog $groups.<type> whose value becomes the product account
    // external key (e.g. 'company'). NULL = no account mapping.
    accountGroupType: text('account_group_type'),
    status: text('status').notNull().default('active'),
    // Health readback. measuring_since = connected_at: V1 has no historical
    // backfill, so coverage honestly starts at connect time.
    connectedAt: timestamp('connected_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    lastReceivedAt: timestamp('last_received_at', { withTimezone: true, mode: 'date' }),
    lastSuccessAt: timestamp('last_success_at', { withTimezone: true, mode: 'date' }),
    lastErrorAt: timestamp('last_error_at', { withTimezone: true, mode: 'date' }),
    lastErrorCode: text('last_error_code'),
    receivedCount: integer('received_count').notNull().default(0),
    processedCount: integer('processed_count').notNull().default(0),
    errorCount: integer('error_count').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('posthog_sources_site_uq').on(t.siteId),
    uniqueIndex('posthog_sources_uid_uq').on(t.sourceUid),
    index('posthog_sources_status').on(t.status),
    check('posthog_sources_status_ck', sql`${t.status} IN ('active', 'disabled')`),
    check('posthog_sources_credential_version_ck', sql`${t.credentialVersion} >= 1`),
    check(
      'posthog_sources_error_pair_ck',
      sql`(${t.lastErrorAt} IS NULL) = (${t.lastErrorCode} IS NULL)`,
    ),
    // Counter invariant: received counts every authenticated delivery attempt
    // (processed, duplicate, filtered, malformed, processing-failed); each
    // attempt contributes to at most one of processed/error, never both.
    check(
      'posthog_sources_counters_ck',
      sql`${t.receivedCount} >= 0 AND ${t.processedCount} >= 0 AND ${t.errorCount} >= 0 AND ${t.processedCount} + ${t.errorCount} <= ${t.receivedCount}`,
    ),
  ],
);

// Per-site idempotency ledger for PostHog event UUIDs. Reservation, domain
// write, and terminal status commit in one transaction (stripe_webhook_events
// precedent): a concurrent duplicate blocks on the in-flight insert and then
// observes the committed terminal row.
export const posthogEvents = pgTable(
  'posthog_events',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    sourceId: integer('source_id')
      .notNull()
      .references(() => posthogSources.id, { onDelete: 'cascade' }),
    eventUuid: text('event_uuid').notNull(),
    eventName: text('event_name').notNull(),
    status: text('status').notNull(),
    errorCode: text('error_code'),
    receivedAt: timestamp('received_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    uniqueIndex('posthog_events_site_uuid_uq').on(t.siteId, t.eventUuid),
    index('posthog_events_site_received').on(t.siteId, t.receivedAt),
    check('posthog_events_status_ck', sql`${t.status} IN ('processing', 'processed', 'failed')`),
  ],
);
