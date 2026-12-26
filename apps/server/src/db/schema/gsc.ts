import {
  pgTable,
  serial,
  integer,
  text,
  boolean,
  timestamp,
  real,
  uniqueIndex,
  index,
  check,
  foreignKey,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { sites } from './sites';
import { organization, user } from './auth';

export const appSettings = pgTable(
  'app_settings',
  {
    key: text('key').primaryKey(),
    value: text('value'),
    ciphertextKeyId: text('ciphertext_key_id'),
    credentialVersion: integer('credential_version').default(1).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [check('app_settings_credential_version_ck', sql`${t.credentialVersion} >= 1`)],
);

// Workspace-scoped Google grants. Multiple Google accounts may be active per
// workspace (one row per distinct google_email); each site binding below
// records which workspace connection and property it uses. The legacy singleton
// is platform-admin compatibility state only; runtime site resolution never
// borrows it.
export const gscWorkspaceConnections = pgTable(
  'gsc_workspace_connections',
  {
    id: serial('id').primaryKey(),
    connectionUid: text('connection_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    googleEmail: text('google_email'),
    encryptedRefreshToken: text('encrypted_refresh_token'),
    ciphertextKeyId: text('ciphertext_key_id'),
    credentialVersion: integer('credential_version').default(1).notNull(),
    authorizationVersion: integer('authorization_version').default(1).notNull(),
    status: text('status').default('active').notNull(),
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
    uniqueIndex('gsc_workspace_connections_uid_uq').on(t.connectionUid),
    uniqueIndex('gsc_workspace_connections_org_email_uq')
      .on(t.orgId, sql`lower(${t.googleEmail})`)
      .where(sql`${t.status} <> 'disconnected' AND ${t.googleEmail} IS NOT NULL`),
    uniqueIndex('gsc_workspace_connections_org_id_uq').on(t.orgId, t.id),
    index('gsc_workspace_connections_org_status').on(t.orgId, t.status),
    check(
      'gsc_workspace_connections_status_ck',
      sql`${t.status} IN ('active', 'reconnect_required', 'error', 'disconnecting', 'revocation_failed', 'disconnected')`,
    ),
    check(
      'gsc_workspace_connections_health_ck',
      sql`${t.lastHealthStatus} IS NULL OR ${t.lastHealthStatus} IN ('ok', 'fail', 'unknown')`,
    ),
    check(
      'gsc_workspace_connections_active_credentials_ck',
      sql`${t.status} <> 'active' OR ${t.encryptedRefreshToken} IS NOT NULL`,
    ),
    check(
      'gsc_workspace_connections_authorization_version_ck',
      sql`${t.authorizationVersion} >= 1`,
    ),
    check('gsc_workspace_connections_credential_version_ck', sql`${t.credentialVersion} >= 1`),
  ],
);

// One-time server-side OAuth transaction.  The browser cookie/state is only a
// transport nonce; the callback must also prove that the same human admin,
// organization, redirect URI, and optional site initiated this transaction.
// Storing only a SHA-256 hash keeps the echoed OAuth state out of the database.
export const gscOAuthSessions = pgTable(
  'gsc_oauth_sessions',
  {
    stateHash: text('state_hash').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    siteId: integer('site_id'),
    targetConnectionUid: text('target_connection_uid'),
    // Generation captured when OAuth starts. A callback may only write back to
    // the same authorization generation; disconnect increments the grant
    // version before the provider call and therefore fences an in-flight code.
    authorizationVersion: integer('authorization_version').default(0).notNull(),
    redirectUri: text('redirect_uri').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'gsc_oauth_sessions_org_site_fk',
    }).onDelete('cascade'),
    index('gsc_oauth_sessions_expiry_idx').on(t.expiresAt),
    index('gsc_oauth_sessions_org_idx').on(t.orgId),
    check('gsc_oauth_sessions_authorization_version_ck', sql`${t.authorizationVersion} >= 0`),
  ],
);

// A callback can receive a provider grant just as a local disconnect retires
// its generation. If the compensating provider revoke is unavailable, retain
// that grant encrypted in a durable cleanup row so an explicit disconnect retry
// can finish the revoke instead of silently orphaning the provider grant.
export const gscOAuthCleanups = pgTable(
  'gsc_oauth_cleanups',
  {
    id: serial('id').primaryKey(),
    cleanupUid: text('cleanup_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'restrict' }),
    siteId: integer('site_id'),
    stateHash: text('state_hash'),
    encryptedRefreshToken: text('encrypted_refresh_token'),
    ciphertextKeyId: text('ciphertext_key_id'),
    status: text('status').default('revocation_failed').notNull(),
    lastError: text('last_error').notNull().default('oauth_revoke_failed'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    uniqueIndex('gsc_oauth_cleanups_uid_uq').on(t.cleanupUid),
    index('gsc_oauth_cleanups_org_status_idx').on(t.orgId, t.status),
    foreignKey({
      columns: [t.siteId],
      foreignColumns: [sites.id],
      name: 'gsc_oauth_cleanups_site_fk',
    }).onDelete('set null'),
    check(
      'gsc_oauth_cleanups_status_ck',
      sql`${t.status} IN ('revocation_failed', 'disconnected')`,
    ),
    check(
      'gsc_oauth_cleanups_credentials_ck',
      sql`${t.status} = 'disconnected' OR ${t.encryptedRefreshToken} IS NOT NULL`,
    ),
  ],
);

// LEGACY singleton — the pre-per-site workspace-wide GSC grant (id=1). Kept for
// platform-admin inventory and explicit human adoption only. It is not a
// runtime site fallback and new connections write gsc_workspace_connections.
export const gscConnections = pgTable(
  'gsc_connections',
  {
    id: integer('id').primaryKey(),
    googleEmail: text('google_email'),
    refreshToken: text('refresh_token').notNull(),
    ciphertextKeyId: text('ciphertext_key_id'),
    credentialVersion: integer('credential_version').default(1).notNull(),
    connectedAt: timestamp('connected_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    lastError: text('last_error'),
  },
  (t) => [
    check('gsc_connections_singleton', sql`${t.id} = 1`),
    check('gsc_connections_credential_version_ck', sql`${t.credentialVersion} >= 1`),
  ],
);

// LEGACY per-site GSC OAuth grant. Kept for sites that were connected before
// Workspace connection boundaries were introduced. getSiteConnection may use
// this as a site-owned compatibility grant when no explicit workspace binding
// is active; it never falls through to the singleton.
export const gscSiteConnections = pgTable(
  'gsc_site_connections',
  {
    siteId: integer('site_id')
      .primaryKey()
      .references(() => sites.id, { onDelete: 'cascade' }),
    googleEmail: text('google_email'),
    refreshToken: text('refresh_token'),
    ciphertextKeyId: text('ciphertext_key_id'),
    credentialVersion: integer('credential_version').default(1).notNull(),
    authorizationVersion: integer('authorization_version').default(1).notNull(),
    status: text('status').default('active').notNull(),
    connectedAt: timestamp('connected_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    disconnectedAt: timestamp('disconnected_at', { withTimezone: true, mode: 'date' }),
    lastError: text('last_error'),
  },
  (t) => [
    check('gsc_site_connections_credential_version_ck', sql`${t.credentialVersion} >= 1`),
    check('gsc_site_connections_authorization_version_ck', sql`${t.authorizationVersion} >= 1`),
    check(
      'gsc_site_connections_status_ck',
      sql`${t.status} IN ('active', 'disconnecting', 'revocation_failed', 'disconnected')`,
    ),
    check(
      'gsc_site_connections_active_credentials_ck',
      sql`${t.status} <> 'active' OR ${t.refreshToken} IS NOT NULL`,
    ),
  ],
);

export const gscSiteLinks = pgTable(
  'gsc_site_links',
  {
    siteId: integer('site_id')
      .primaryKey()
      .references(() => sites.id, { onDelete: 'cascade' }),
    orgId: text('org_id').notNull(),
    workspaceConnectionId: integer('workspace_connection_id'),
    gscProperty: text('gsc_property').notNull(),
    status: text('status').default('active'),
    bindingUid: text('binding_uid')
      .default(sql`'gsl_' || replace(gen_random_uuid()::text, '-', '')`)
      .notNull(),
    bindingVersion: integer('binding_version').default(1).notNull(),
    lastSyncAt: timestamp('last_sync_at', { withTimezone: true, mode: 'date' }),
    aiTotalsSyncedThrough: text('ai_totals_synced_through'),
    aiPagesSyncedThrough: text('ai_pages_synced_through'),
    lastError: text('last_error'),
    linkedAt: timestamp('linked_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'gsc_site_links_org_site_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.orgId, t.workspaceConnectionId],
      foreignColumns: [gscWorkspaceConnections.orgId, gscWorkspaceConnections.id],
      name: 'gsc_site_links_org_connection_fk',
    }).onDelete('cascade'),
    uniqueIndex('gsc_site_links_binding_uid_uq').on(t.bindingUid),
    index('gsc_site_links_org_connection').on(t.orgId, t.workspaceConnectionId),
    check('gsc_site_links_binding_version_ck', sql`${t.bindingVersion} >= 1`),
  ],
);

export const gscDaily = pgTable(
  'gsc_daily',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    date: text('date').notNull(),
    query: text('query').notNull(),
    page: text('page'),
    clicks: integer('clicks').default(0),
    impressions: integer('impressions').default(0),
    ctr: real('ctr').default(0),
    position: real('position').default(0),
  },
  (t) => [
    uniqueIndex('gsc_daily_site_date_query_page_uq').on(t.siteId, t.date, t.query, t.page),
    index('idx_gsc_daily_site_date').on(t.siteId, t.date),
    index('idx_gsc_daily_site_query').on(t.siteId, t.query),
  ],
);

export const gscDailyPages = pgTable(
  'gsc_daily_pages',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    date: text('date').notNull(),
    page: text('page').notNull(),
    clicks: integer('clicks').default(0),
    impressions: integer('impressions').default(0),
    ctr: real('ctr').default(0),
    position: real('position').default(0),
  },
  (t) => [
    uniqueIndex('gsc_daily_pages_site_date_page_uq').on(t.siteId, t.date, t.page),
    index('idx_gsc_pages_site_date').on(t.siteId, t.date),
  ],
);

export const gscDailyTotals = pgTable(
  'gsc_daily_totals',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    date: text('date').notNull(),
    clicks: integer('clicks').default(0),
    impressions: integer('impressions').default(0),
    ctr: real('ctr').default(0),
    position: real('position').default(0),
  },
  (t) => [
    uniqueIndex('gsc_daily_totals_site_date_uq').on(t.siteId, t.date),
    index('idx_gsc_totals_site_date').on(t.siteId, t.date),
  ],
);

export const gscDailyCountries = pgTable(
  'gsc_daily_countries',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    date: text('date').notNull(),
    country: text('country').notNull(),
    clicks: integer('clicks').default(0),
    impressions: integer('impressions').default(0),
    ctr: real('ctr').default(0),
    position: real('position').default(0),
  },
  (t) => [
    uniqueIndex('gsc_daily_countries_site_date_country_uq').on(t.siteId, t.date, t.country),
    index('idx_gsc_countries_site_date').on(t.siteId, t.date),
  ],
);

export const gscDailyDevices = pgTable(
  'gsc_daily_devices',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    date: text('date').notNull(),
    device: text('device').notNull(),
    clicks: integer('clicks').default(0),
    impressions: integer('impressions').default(0),
    ctr: real('ctr').default(0),
    position: real('position').default(0),
  },
  (t) => [
    uniqueIndex('gsc_daily_devices_site_date_device_uq').on(t.siteId, t.date, t.device),
    index('idx_gsc_devices_site_date').on(t.siteId, t.date),
  ],
);

export const gscDailyQueryPage = pgTable(
  'gsc_daily_query_page',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    date: text('date').notNull(),
    query: text('query').notNull(),
    page: text('page').notNull(),
    clicks: integer('clicks').default(0),
    impressions: integer('impressions').default(0),
    ctr: real('ctr').default(0),
    position: real('position').default(0),
  },
  (t) => [
    uniqueIndex('gsc_daily_qp_site_date_query_page_uq').on(t.siteId, t.date, t.query, t.page),
    index('idx_gsc_qp_site_page_date').on(t.siteId, t.page, t.date),
    index('idx_gsc_qp_site_query_date').on(t.siteId, t.query, t.date),
  ],
);

export const gscTrends = pgTable(
  'gsc_trends',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    query: text('query').notNull(),
    clicks28d: integer('clicks_28d').default(0),
    clicksPrev28d: integer('clicks_prev_28d').default(0),
    deltaClicks: integer('delta_clicks').default(0),
    impressions28d: integer('impressions_28d').default(0),
    impressionsPrev28d: integer('impressions_prev_28d').default(0),
    position28d: real('position_28d').default(0),
    positionPrev28d: real('position_prev_28d').default(0),
    deltaPosition: real('delta_position').default(0),
    ctr28d: real('ctr_28d').default(0),
    status: text('status'),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('gsc_trends_site_query_uq').on(t.siteId, t.query),
    index('idx_gsc_trends_site_status').on(t.siteId, t.status),
  ],
);

export const gscPageTrends = pgTable(
  'gsc_page_trends',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    page: text('page').notNull(),
    clicks28d: integer('clicks_28d').default(0),
    clicksPrev28d: integer('clicks_prev_28d').default(0),
    deltaClicks: integer('delta_clicks').default(0),
    impressions28d: integer('impressions_28d').default(0),
    impressionsPrev28d: integer('impressions_prev_28d').default(0),
    position28d: real('position_28d').default(0),
    positionPrev28d: real('position_prev_28d').default(0),
    deltaPosition: real('delta_position').default(0),
    ctr28d: real('ctr_28d').default(0),
    status: text('status'),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    uniqueIndex('gsc_page_trends_site_page_uq').on(t.siteId, t.page),
    index('idx_gsc_page_trends_site_status').on(t.siteId, t.status),
  ],
);

// Isolated Google Search Console `scope: "generativeAi"` metrics (AI Overviews,
// AI Mode). Data is available from 2026-05-18 and is already included inside
// `scope: "overall"` totals — never add these rows to gsc_daily_totals.
// Google omits `position` and `query` for the generativeAi scope.
export const gscDailyAiTotals = pgTable(
  'gsc_daily_ai_totals',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    date: text('date').notNull(),
    clicks: integer('clicks').default(0),
    impressions: integer('impressions').default(0),
    ctr: real('ctr').default(0),
  },
  (t) => [
    uniqueIndex('gsc_daily_ai_totals_site_date_uq').on(t.siteId, t.date),
    index('idx_gsc_ai_totals_site_date').on(t.siteId, t.date),
  ],
);

export const gscDailyAiPages = pgTable(
  'gsc_daily_ai_pages',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    date: text('date').notNull(),
    page: text('page').notNull(),
    clicks: integer('clicks').default(0),
    impressions: integer('impressions').default(0),
    ctr: real('ctr').default(0),
  },
  (t) => [
    uniqueIndex('gsc_daily_ai_pages_site_date_page_uq').on(t.siteId, t.date, t.page),
    index('idx_gsc_ai_pages_site_date').on(t.siteId, t.date),
  ],
);

// Daily snapshots of GSC Sitemaps API health (including submitted vs indexed counts)
// so indexing collapses and sitemap errors leave a durable historical record.
export const gscSitemapSnapshots = pgTable(
  'gsc_sitemap_snapshots',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    snapshotDate: text('snapshot_date').notNull(),
    sitemapPath: text('sitemap_path').notNull(),
    type: text('type').default('unknown').notNull(),
    isPending: boolean('is_pending').default(false).notNull(),
    isSitemapsIndex: boolean('is_sitemaps_index').default(false).notNull(),
    errors: integer('errors').default(0).notNull(),
    warnings: integer('warnings').default(0).notNull(),
    submittedUrls: integer('submitted_urls').default(0).notNull(),
    indexedUrls: integer('indexed_urls').default(0).notNull(),
    lastSubmitted: timestamp('last_submitted', { withTimezone: true, mode: 'date' }),
    lastDownloaded: timestamp('last_downloaded', { withTimezone: true, mode: 'date' }),
    checkedAt: timestamp('checked_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('gsc_sitemap_snapshots_site_date_path_uq').on(
      t.siteId,
      t.snapshotDate,
      t.sitemapPath,
    ),
    index('idx_gsc_sitemap_snapshots_site_date').on(t.siteId, t.snapshotDate),
  ],
);

// Daily stratified GSC URL Inspection API samples (up to 50 sitemap URLs/site/day)
// to detect low indexed ratios and "Discovered - currently not indexed" traps.
export const gscIndexSamples = pgTable(
  'gsc_index_samples',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    sampledDate: text('sampled_date').notNull(),
    url: text('url').notNull(),
    verdict: text('verdict'),
    coverageState: text('coverage_state'),
    indexingState: text('indexing_state'),
    pageFetchState: text('page_fetch_state'),
    lastCrawlTime: timestamp('last_crawl_time', { withTimezone: true, mode: 'date' }),
    googleCanonical: text('google_canonical'),
    inspectedAt: timestamp('inspected_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
  },
  (t) => [
    uniqueIndex('gsc_index_samples_site_date_url_uq').on(t.siteId, t.sampledDate, t.url),
    index('idx_gsc_index_samples_site_date').on(t.siteId, t.sampledDate),
  ],
);
