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

export type BingExternalAccount = {
  label?: string;
  siteCount?: number;
};

export const bingProviderConnections = pgTable(
  'bing_provider_connections',
  {
    id: serial('id').primaryKey(),
    connectionUid: text('connection_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    authMode: text('auth_mode').notNull().default('oauth'),
    encryptedCredentials: text('encrypted_credentials'),
    ciphertextKeyId: text('ciphertext_key_id'),
    scopesJson: jsonb('scopes_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    providerAccountFingerprint: text('provider_account_fingerprint'),
    authorizationVersion: integer('authorization_version').notNull().default(1),
    credentialVersion: integer('credential_version').notNull().default(1),
    status: text('status').notNull().default('active'),
    externalAccountJson: jsonb('external_account_json').$type<BingExternalAccount>(),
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
    uniqueIndex('bing_provider_connections_uid_uq').on(t.connectionUid),
    unique('bing_provider_connections_org_id_uq').on(t.orgId, t.id),
    uniqueIndex('bing_provider_connections_org_fingerprint_uq')
      .on(t.orgId, t.providerAccountFingerprint)
      .where(sql`${t.status} = 'active' AND ${t.providerAccountFingerprint} IS NOT NULL`),
    index('bing_provider_connections_org_status').on(t.orgId, t.status),
    check('bing_provider_connections_auth_mode_ck', sql`${t.authMode} IN ('oauth', 'api_token')`),
    check(
      'bing_provider_connections_status_ck',
      sql`${t.status} IN ('active', 'reconnect_required', 'error', 'disconnecting', 'revocation_failed', 'disconnected')`,
    ),
    check(
      'bing_provider_connections_health_ck',
      sql`${t.lastHealthStatus} IS NULL OR ${t.lastHealthStatus} IN ('ok', 'fail', 'unknown')`,
    ),
    check(
      'bing_provider_connections_active_credentials_ck',
      sql`${t.status} <> 'active' OR ${t.encryptedCredentials} IS NOT NULL`,
    ),
    check(
      'bing_provider_connections_authorization_version_ck',
      sql`${t.authorizationVersion} >= 1`,
    ),
    check('bing_provider_connections_credential_version_ck', sql`${t.credentialVersion} >= 1`),
    check(
      'bing_provider_connections_scopes_ck',
      sql`jsonb_typeof(${t.scopesJson}) = 'array' AND jsonb_array_length(${t.scopesJson}) <= 50`,
    ),
  ],
);

export const bingSiteBindings = pgTable(
  'bing_site_bindings',
  {
    id: serial('id').primaryKey(),
    bindingUid: text('binding_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id').notNull(),
    connectionId: integer('connection_id').notNull(),
    bingSiteUrl: text('bing_site_url').notNull(),
    bindingVersion: integer('binding_version').notNull().default(1),
    status: text('status').notNull().default('draft'),
    lastSyncAt: timestamp('last_sync_at', { withTimezone: true, mode: 'date' }),
    lastHealthCheckAt: timestamp('last_health_check_at', { withTimezone: true, mode: 'date' }),
    lastHealthStatus: text('last_health_status'),
    lastHealthError: text('last_health_error'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('bing_site_bindings_uid_uq').on(t.bindingUid),
    unique('bing_site_bindings_org_site_id_uq').on(t.orgId, t.siteId, t.id),
    unique('bing_site_bindings_org_site_id_connection_uq').on(
      t.orgId,
      t.siteId,
      t.id,
      t.connectionId,
    ),
    uniqueIndex('bing_site_bindings_site_uq').on(t.siteId),
    index('bing_site_bindings_org_connection').on(t.orgId, t.connectionId, t.status),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'bing_site_bindings_org_site_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.orgId, t.connectionId],
      foreignColumns: [bingProviderConnections.orgId, bingProviderConnections.id],
      name: 'bing_site_bindings_org_connection_fk',
    }).onDelete('cascade'),
    check('bing_site_bindings_binding_version_ck', sql`${t.bindingVersion} >= 1`),
    check(
      'bing_site_bindings_status_ck',
      sql`${t.status} IN ('draft', 'pending', 'active', 'error', 'disabled')`,
    ),
    check(
      'bing_site_bindings_health_ck',
      sql`${t.lastHealthStatus} IS NULL OR ${t.lastHealthStatus} IN ('ok', 'fail', 'unknown')`,
    ),
    check('bing_site_bindings_url_ck', sql`length(${t.bingSiteUrl}) BETWEEN 1 AND 2048`),
  ],
);

export const bingOAuthSessions = pgTable(
  'bing_oauth_sessions',
  {
    stateHash: text('state_hash').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    siteId: integer('site_id'),
    encryptedCodeVerifier: text('encrypted_code_verifier').notNull(),
    ciphertextKeyId: text('ciphertext_key_id'),
    credentialVersion: integer('credential_version').notNull().default(1),
    redirectUri: text('redirect_uri').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'bing_oauth_sessions_org_site_fk',
    }).onDelete('cascade'),
    index('bing_oauth_sessions_expiry_idx').on(t.expiresAt),
    index('bing_oauth_sessions_org_user_idx').on(t.orgId, t.userId),
    check('bing_oauth_sessions_credential_version_ck', sql`${t.credentialVersion} >= 1`),
  ],
);

export const indexNowSiteCredentials = pgTable(
  'indexnow_site_credentials',
  {
    id: serial('id').primaryKey(),
    credentialUid: text('credential_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id').notNull(),
    encryptedKey: text('encrypted_key'),
    verificationUrl: text('verification_url'),
    ciphertextKeyId: text('ciphertext_key_id'),
    credentialVersion: integer('credential_version').notNull().default(1),
    authorizationVersion: integer('authorization_version').notNull().default(1),
    status: text('status').notNull().default('pending'),
    lastVerifiedAt: timestamp('last_verified_at', { withTimezone: true, mode: 'date' }),
    lastHealthStatus: text('last_health_status'),
    lastHealthError: text('last_health_error'),
    createdByUserId: text('created_by_user_id').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('indexnow_site_credentials_uid_uq').on(t.credentialUid),
    unique('indexnow_site_credentials_org_site_id_uq').on(t.orgId, t.siteId, t.id),
    unique('indexnow_site_credentials_org_id_uq').on(t.orgId, t.id),
    uniqueIndex('indexnow_site_credentials_site_uq').on(t.siteId),
    index('indexnow_site_credentials_org_status').on(t.orgId, t.status),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'indexnow_site_credentials_org_site_fk',
    }).onDelete('cascade'),
    check(
      'indexnow_site_credentials_status_ck',
      sql`${t.status} IN ('pending', 'active', 'error', 'disabled')`,
    ),
    check('indexnow_site_credentials_version_ck', sql`${t.credentialVersion} >= 1`),
    check(
      'indexnow_site_credentials_active_key_ck',
      sql`${t.status} <> 'active' OR (${t.encryptedKey} IS NOT NULL AND ${t.verificationUrl} IS NOT NULL AND ${t.ciphertextKeyId} IS NOT NULL)`,
    ),
    check(
      'indexnow_site_credentials_health_ck',
      sql`${t.lastHealthStatus} IS NULL OR ${t.lastHealthStatus} IN ('ok', 'fail', 'unknown')`,
    ),
    check(
      'indexnow_site_credentials_authorization_version_ck',
      sql`${t.authorizationVersion} >= 1`,
    ),
  ],
);

export const bingSubmissions = pgTable(
  'bing_submissions',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id').notNull(),
    bindingId: integer('binding_id').notNull(),
    connectionId: integer('connection_id').notNull(),
    authorizationVersion: integer('authorization_version').notNull(),
    credentialVersion: integer('credential_version').notNull(),
    bindingVersion: integer('binding_version').notNull(),
    urlsJson: jsonb('urls_json').$type<string[]>().notNull(),
    responseStatus: integer('response_status'),
    status: text('status').notNull().default('pending'),
    attemptCount: integer('attempt_count').notNull().default(0),
    claimedAt: timestamp('claimed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    foreignKey({
      columns: [t.orgId, t.siteId, t.bindingId, t.connectionId],
      foreignColumns: [
        bingSiteBindings.orgId,
        bingSiteBindings.siteId,
        bingSiteBindings.id,
        bingSiteBindings.connectionId,
      ],
      name: 'bing_submissions_org_site_binding_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.orgId, t.connectionId],
      foreignColumns: [bingProviderConnections.orgId, bingProviderConnections.id],
      name: 'bing_submissions_org_connection_fk',
    }).onDelete('cascade'),
    check(
      'bing_submissions_url_count_ck',
      sql`jsonb_typeof(${t.urlsJson}) = 'array' AND jsonb_array_length(${t.urlsJson}) BETWEEN 1 AND 500`,
    ),
    check(
      'bing_submissions_status_ck',
      sql`${t.status} IN ('pending', 'dispatching', 'accepted', 'rejected', 'failed', 'retired')`,
    ),
    check(
      'bing_submissions_versions_ck',
      sql`${t.authorizationVersion} >= 1 AND ${t.credentialVersion} >= 1 AND ${t.bindingVersion} >= 1`,
    ),
    check('bing_submissions_attempt_count_ck', sql`${t.attemptCount} >= 0`),
  ],
);

export const indexNowSubmissions = pgTable(
  'indexnow_submissions',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id').notNull(),
    credentialId: integer('credential_id').notNull(),
    authorizationVersion: integer('authorization_version').notNull(),
    credentialVersion: integer('credential_version').notNull(),
    urlsJson: jsonb('urls_json').$type<string[]>().notNull(),
    urlCount: integer('url_count').notNull(),
    responseStatus: integer('response_status'),
    status: text('status').notNull(),
    attemptCount: integer('attempt_count').notNull().default(0),
    claimedAt: timestamp('claimed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'indexnow_submissions_org_site_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.orgId, t.siteId, t.credentialId],
      foreignColumns: [
        indexNowSiteCredentials.orgId,
        indexNowSiteCredentials.siteId,
        indexNowSiteCredentials.id,
      ],
      name: 'indexnow_submissions_org_site_credential_fk',
    }).onDelete('cascade'),
    check('indexnow_submissions_url_count_ck', sql`${t.urlCount} BETWEEN 1 AND 10000`),
    check(
      'indexnow_submissions_urls_ck',
      sql`jsonb_typeof(${t.urlsJson}) = 'array' AND jsonb_array_length(${t.urlsJson}) = ${t.urlCount}`,
    ),
    check(
      'indexnow_submissions_status_ck',
      sql`${t.status} IN ('pending', 'dispatching', 'accepted', 'rejected', 'failed', 'retired')`,
    ),
    check('indexnow_submissions_attempt_count_ck', sql`${t.attemptCount} >= 0`),
  ],
);
