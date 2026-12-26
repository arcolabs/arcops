import { sql } from 'drizzle-orm';
import {
  pgTable,
  serial,
  integer,
  text,
  timestamp,
  jsonb,
  index,
  unique,
  uniqueIndex,
  check,
  foreignKey,
} from 'drizzle-orm/pg-core';

import { organization, user } from './auth';
import { sites } from './sites';

export type YandexExternalAccount = {
  userId?: string;
  hostCount?: number;
};

export type YandexSiteProblemSeverity =
  | 'FATAL'
  | 'CRITICAL'
  | 'POSSIBLE_PROBLEM'
  | 'RECOMMENDATION';

export type YandexSiteProblemItem = {
  type: string;
  severity: YandexSiteProblemSeverity;
  state: 'PRESENT' | 'ABSENT';
  lastStateUpdate?: string | null;
};

export type YandexDailyStat = {
  date: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
};

export type YandexQueryRow = {
  query: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number;
};

export type YandexRecrawlQuota = {
  dailyQuota: number;
  quotaRemainder: number;
};

export type YandexCachedSnapshot = {
  fetchedAt: string;
  fromDt: string;
  toDt: string;
  previousFromDt?: string;
  previousToDt?: string;
  trafficAvailable?: boolean;
  diagnosticsAvailable?: boolean;
  summary: {
    sqi: number | null;
    searchablePagesCount: number | null;
    excludedPagesCount: number | null;
    problemCounts: Record<string, number>;
  };
  problems: YandexSiteProblemItem[];
  currentTotals: {
    clicks: number;
    impressions: number;
    ctr: number;
    position: number;
  };
  previousTotals: {
    clicks: number;
    impressions: number;
    ctr: number;
    position: number;
  };
  daily: YandexDailyStat[];
  previousDaily?: YandexDailyStat[];
  queries: YandexQueryRow[];
  quota: YandexRecrawlQuota | null;
};

export const yandexProviderConnections = pgTable(
  'yandex_provider_connections',
  {
    id: serial('id').primaryKey(),
    connectionUid: text('connection_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    authMode: text('auth_mode').notNull().default('api_token'),
    encryptedCredentials: text('encrypted_credentials'),
    ciphertextKeyId: text('ciphertext_key_id'),
    scopesJson: jsonb('scopes_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    providerAccountFingerprint: text('provider_account_fingerprint'),
    yandexUserId: text('yandex_user_id'),
    authorizationVersion: integer('authorization_version').notNull().default(1),
    credentialVersion: integer('credential_version').notNull().default(1),
    status: text('status').notNull().default('active'),
    externalAccountJson: jsonb('external_account_json').$type<YandexExternalAccount>(),
    lastHealthCheckAt: timestamp('last_health_check_at', { withTimezone: true, mode: 'date' }),
    lastHealthStatus: text('last_health_status'),
    lastHealthError: text('last_health_error'),
    createdByUserId: text('created_by_user_id').references(() => user.id, { onDelete: 'set null' }),
    disconnectedAt: timestamp('disconnected_at', { withTimezone: true, mode: 'date' }),
    connectedAt: timestamp('connected_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('yandex_provider_connections_uid_uq').on(t.connectionUid),
    unique('yandex_provider_connections_org_id_uq').on(t.orgId, t.id),
    uniqueIndex('yandex_provider_connections_org_fingerprint_uq')
      .on(t.orgId, t.providerAccountFingerprint)
      .where(sql`${t.status} = 'active' AND ${t.providerAccountFingerprint} IS NOT NULL`),
    index('yandex_provider_connections_org_status').on(t.orgId, t.status),
    check('yandex_provider_connections_auth_mode_ck', sql`${t.authMode} IN ('oauth', 'api_token')`),
    check(
      'yandex_provider_connections_status_ck',
      sql`${t.status} IN ('active', 'reconnect_required', 'error', 'disconnecting', 'revocation_failed', 'disconnected')`,
    ),
    check(
      'yandex_provider_connections_health_ck',
      sql`${t.lastHealthStatus} IS NULL OR ${t.lastHealthStatus} IN ('ok', 'fail', 'unknown')`,
    ),
    check(
      'yandex_provider_connections_active_credentials_ck',
      sql`${t.status} <> 'active' OR ${t.encryptedCredentials} IS NOT NULL`,
    ),
    check(
      'yandex_provider_connections_authorization_version_ck',
      sql`${t.authorizationVersion} >= 1`,
    ),
    check('yandex_provider_connections_credential_version_ck', sql`${t.credentialVersion} >= 1`),
    check(
      'yandex_provider_connections_scopes_ck',
      sql`jsonb_typeof(${t.scopesJson}) = 'array' AND jsonb_array_length(${t.scopesJson}) <= 50`,
    ),
  ],
);

export const yandexSiteBindings = pgTable(
  'yandex_site_bindings',
  {
    id: serial('id').primaryKey(),
    bindingUid: text('binding_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id').notNull(),
    connectionId: integer('connection_id').notNull(),
    yandexHostId: text('yandex_host_id').notNull(),
    yandexHostUrl: text('yandex_host_url').notNull(),
    bindingVersion: integer('binding_version').notNull().default(1),
    status: text('status').notNull().default('active'),
    snapshotJson: jsonb('snapshot_json').$type<YandexCachedSnapshot | null>(),
    lastSyncAt: timestamp('last_sync_at', { withTimezone: true, mode: 'date' }),
    lastHealthCheckAt: timestamp('last_health_check_at', { withTimezone: true, mode: 'date' }),
    lastHealthStatus: text('last_health_status'),
    lastHealthError: text('last_health_error'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('yandex_site_bindings_uid_uq').on(t.bindingUid),
    uniqueIndex('yandex_site_bindings_org_site_uq').on(t.orgId, t.siteId),
    unique('yandex_site_bindings_org_site_id_uq').on(t.orgId, t.siteId, t.id),
    index('yandex_site_bindings_org_connection').on(t.orgId, t.connectionId, t.status),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'yandex_site_bindings_org_site_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.orgId, t.connectionId],
      foreignColumns: [yandexProviderConnections.orgId, yandexProviderConnections.id],
      name: 'yandex_site_bindings_org_connection_fk',
    }).onDelete('cascade'),
    check('yandex_site_bindings_binding_version_ck', sql`${t.bindingVersion} >= 1`),
    check(
      'yandex_site_bindings_status_ck',
      sql`${t.status} IN ('draft', 'active', 'error', 'disabled')`,
    ),
    check(
      'yandex_site_bindings_health_ck',
      sql`${t.lastHealthStatus} IS NULL OR ${t.lastHealthStatus} IN ('ok', 'fail', 'unknown')`,
    ),
    check('yandex_site_bindings_host_id_ck', sql`length(${t.yandexHostId}) BETWEEN 1 AND 512`),
    check('yandex_site_bindings_host_url_ck', sql`length(${t.yandexHostUrl}) BETWEEN 1 AND 2048`),
  ],
);
