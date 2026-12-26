import { sql } from 'drizzle-orm';
import {
  pgTable,
  serial,
  integer,
  boolean,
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

export type EmailConnectionExternalAccount = {
  label?: string;
  accounts?: Array<{ id: string; name: string }>;
  quota?: {
    source: 'provider_headers';
    dailyUsed?: string;
    monthlyUsed?: string;
  };
  rateLimit?: {
    limit?: number;
    remaining?: number;
    resetSeconds?: number;
    state?: string;
    policy?: string;
  };
};

export type EmailChannelProviderResource = {
  accountId?: string;
  zoneId?: string;
  domainId?: string;
  webhookId?: string;
  routingRuleId?: string;
  workerName?: string;
  workerSecretAuthorizationVersion?: number;
  sendingSubdomainId?: string;
};

export type EmailReceiveAddressProviderResource = {
  ruleId?: string;
  /** Snapshot of the Cloudflare rule before the last Arcops write (disable /
   * replacement rollback). `matcher`/`action` are the single matcher/action
   * pairs Arcops writes; a rule Arcops did not author has no snapshot here.
   */
  ruleSnapshot?: {
    name?: string;
    enabled?: boolean;
    matcher?: { type: string; field: string; value: string };
    action?: { type: string; value: string };
  };
};

/**
 * Sidecar capturing a previously-bound primary address + its live Cloudflare
 * Email Routing rule id at the moment the primary was renamed (reconfigure
 * branch of `syncPrimaryReceiveAddress`). After the rewrite the old address no
 * longer has a matching `email_receive_addresses` row, so the only Arcops-side
 * record that can drive a later `cloudflare.email_routing.rule.disable` op is
 * this sidecar. It persists across the save -> review -> apply workflow so the
 * orphan CF rule is retired on the next reviewed apply rather than left
 * enabled and silently dropping mail. `lastError` carries the cleanup-attempt
 * error when a disable readback is unconfirmed, so the failure is observable
 * without flipping the new address to `error` (preserve-delivery semantics).
 */
export type EmailReceiveAddressPendingDisableRule = {
  address: string;
  ruleId: string;
  lastError?: string | null;
};

export type EmailDnsRecord = {
  type: string;
  name: string;
  value: string;
  priority?: number;
  status?: 'required' | 'present' | 'conflict';
};

export const emailProviderConnections = pgTable(
  'email_provider_connections',
  {
    id: serial('id').primaryKey(),
    connectionUid: text('connection_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    providerAccountKey: text('provider_account_key'),
    authMode: text('auth_mode').notNull().default('oauth'),
    encryptedCredentials: text('encrypted_credentials'),
    ciphertextKeyId: text('ciphertext_key_id'),
    scopesJson: jsonb('scopes_json')
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    tokenExpiresAt: timestamp('token_expires_at', { withTimezone: true, mode: 'date' }),
    externalAccountJson: jsonb('external_account_json').$type<EmailConnectionExternalAccount>(),
    authorizationVersion: integer('authorization_version').notNull().default(1),
    credentialVersion: integer('credential_version').notNull().default(1),
    status: text('status').notNull().default('active'),
    lastHealthCheckAt: timestamp('last_health_check_at', { withTimezone: true, mode: 'date' }),
    lastHealthStatus: text('last_health_status'),
    lastHealthError: text('last_health_error'),
    createdByUserId: text('created_by_user_id').references(() => user.id, { onDelete: 'set null' }),
    disconnectedAt: timestamp('disconnected_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('email_provider_connections_uid_uq').on(t.connectionUid),
    uniqueIndex('email_provider_connections_org_provider_acct_uq')
      .on(t.orgId, t.provider, t.providerAccountKey)
      .where(sql`${t.status} <> 'disconnected' AND ${t.providerAccountKey} IS NOT NULL`),
    unique('email_provider_connections_org_id_uq').on(t.orgId, t.id),
    index('email_provider_connections_org_status').on(t.orgId, t.status),
    index('idx_email_provider_connections_org_provider').on(t.orgId, t.provider, t.status),
    check(
      'email_provider_connections_provider_ck',
      sql`${t.provider} IN ('resend', 'cloudflare_email')`,
    ),
    check('email_provider_connections_auth_mode_ck', sql`${t.authMode} IN ('oauth', 'api_token')`),
    check(
      'email_provider_connections_status_ck',
      sql`${t.status} IN ('active', 'reconnect_required', 'error', 'disconnecting', 'revocation_failed', 'disconnected')`,
    ),
    check(
      'email_provider_connections_health_ck',
      sql`${t.lastHealthStatus} IS NULL OR ${t.lastHealthStatus} IN ('ok', 'fail', 'unknown')`,
    ),
    check(
      'email_provider_connections_active_credentials_ck',
      sql`${t.status} <> 'active' OR ${t.encryptedCredentials} IS NOT NULL`,
    ),
    check(
      'email_provider_connections_authorization_version_ck',
      sql`${t.authorizationVersion} >= 1`,
    ),
    check('email_provider_connections_credential_version_ck', sql`${t.credentialVersion} >= 1`),
    check(
      'email_provider_connections_scopes_ck',
      sql`jsonb_typeof(${t.scopesJson}) = 'array' AND jsonb_array_length(${t.scopesJson}) <= 50`,
    ),
  ],
);

export const emailSiteChannels = pgTable(
  'email_site_channels',
  {
    id: serial('id').primaryKey(),
    channelUid: text('channel_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id').notNull(),
    direction: text('direction').notNull(),
    connectionId: integer('connection_id').notNull(),
    address: text('address').notNull(),
    domain: text('domain').notNull(),
    bindingVersion: integer('binding_version').notNull().default(1),
    status: text('status').notNull().default('draft'),
    providerResourceJson: jsonb('provider_resource_json').$type<EmailChannelProviderResource>(),
    dnsRecordsJson: jsonb('dns_records_json').$type<EmailDnsRecord[]>(),
    lastHealthCheckAt: timestamp('last_health_check_at', { withTimezone: true, mode: 'date' }),
    lastHealthStatus: text('last_health_status'),
    lastHealthError: text('last_health_error'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('email_site_channels_uid_uq').on(t.channelUid),
    uniqueIndex('email_site_channels_site_direction_uq').on(t.siteId, t.direction),
    // Composite unique backing the tenant-scoped receive-address FK
    // (email_receive_addresses.org_id, site_id, channel_id) so an address row
    // can never pair a channel with a site that owns a different channel.
    unique('email_site_channels_org_site_id_uq').on(t.orgId, t.siteId, t.id),
    uniqueIndex('email_site_channels_org_receive_address_uq')
      .on(t.orgId, sql`lower(${t.address})`)
      .where(sql`${t.direction} = 'receive' AND ${t.status} <> 'disabled'`),
    index('email_site_channels_connection').on(t.connectionId, t.status),
    index('email_site_channels_org_site').on(t.orgId, t.siteId),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'email_site_channels_org_site_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.orgId, t.connectionId],
      foreignColumns: [emailProviderConnections.orgId, emailProviderConnections.id],
      name: 'email_site_channels_org_connection_fk',
    }).onDelete('cascade'),
    check('email_site_channels_direction_ck', sql`${t.direction} IN ('send', 'receive')`),
    check('email_site_channels_binding_version_ck', sql`${t.bindingVersion} >= 1`),
    check(
      'email_site_channels_status_ck',
      sql`${t.status} IN ('draft', 'pending_dns', 'pending_provider', 'active', 'error', 'disabled')`,
    ),
    check(
      'email_site_channels_health_ck',
      sql`${t.lastHealthStatus} IS NULL OR ${t.lastHealthStatus} IN ('ok', 'fail', 'unknown')`,
    ),
    check('email_site_channels_address_lower_ck', sql`${t.address} = lower(${t.address})`),
    check('email_site_channels_domain_lower_ck', sql`${t.domain} = lower(${t.domain})`),
    check(
      'email_site_channels_address_domain_ck',
      sql`length(${t.address}) BETWEEN 3 AND 320 AND length(${t.domain}) BETWEEN 1 AND 253 AND split_part(${t.address}, '@', 2) = ${t.domain}`,
    ),
  ],
);

export const emailReceiveAddresses = pgTable(
  'email_receive_addresses',
  {
    id: serial('id').primaryKey(),
    addressUid: text('address_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id').notNull(),
    channelId: integer('channel_id').notNull(),
    address: text('address').notNull(),
    localPart: text('local_part').notNull(),
    isPrimary: boolean('is_primary').notNull().default(false),
    desiredEnabled: boolean('desired_enabled').notNull().default(true),
    status: text('status').notNull().default('draft'),
    providerResourceJson:
      jsonb('provider_resource_json').$type<EmailReceiveAddressProviderResource>(),
    pendingDisableRuleJson: jsonb(
      'pending_disable_rule_json',
    ).$type<EmailReceiveAddressPendingDisableRule>(),
    lastHealthCheckAt: timestamp('last_health_check_at', { withTimezone: true, mode: 'date' }),
    lastHealthStatus: text('last_health_status'),
    lastHealthError: text('last_health_error'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('email_receive_addresses_uid_uq').on(t.addressUid),
    // A disabled address can be re-added later; an enabled one is unique in the
    // Workspace so two sites can never race for the same exact inbox address.
    uniqueIndex('email_receive_addresses_org_address_uq')
      .on(t.orgId, sql`lower(${t.address})`)
      .where(sql`${t.status} <> 'disabled'`),
    // A disabled historical row may coexist with a replacement, but two rows
    // can never both express the intent to own the same receiving address.
    uniqueIndex('email_receive_addresses_org_desired_address_uq')
      .on(t.orgId, sql`lower(${t.address})`)
      .where(sql`${t.desiredEnabled}`),
    uniqueIndex('email_receive_addresses_channel_primary_uq')
      .on(t.channelId)
      .where(sql`${t.isPrimary}`),
    index('email_receive_addresses_channel_status').on(t.channelId, t.status),
    index('email_receive_addresses_org_site').on(t.orgId, t.siteId),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'email_receive_addresses_org_site_fk',
    }).onDelete('cascade'),
    // A three-column FK (org, site, channel) binds the address to the channel
    // AND to the channel's site: the address row's site_id must equal the
    // channel row's site_id inside the same workspace.
    foreignKey({
      columns: [t.orgId, t.siteId, t.channelId],
      foreignColumns: [emailSiteChannels.orgId, emailSiteChannels.siteId, emailSiteChannels.id],
      name: 'email_receive_addresses_org_site_channel_fk',
    }).onDelete('cascade'),
    check(
      'email_receive_addresses_status_ck',
      sql`${t.status} IN ('draft', 'pending_provider', 'active', 'error', 'disabled')`,
    ),
    check(
      'email_receive_addresses_health_ck',
      sql`${t.lastHealthStatus} IS NULL OR ${t.lastHealthStatus} IN ('ok', 'fail', 'unknown')`,
    ),
    check('email_receive_addresses_address_lower_ck', sql`${t.address} = lower(${t.address})`),
    check('email_receive_addresses_local_lower_ck', sql`${t.localPart} = lower(${t.localPart})`),
    check('email_receive_addresses_local_length_ck', sql`length(${t.localPart}) BETWEEN 1 AND 64`),
    // The address must be a single-domain literal whose local part equals the
    // stored prefix. The authoritative channel domain check is enforced in code
    // (it needs a cross-table reference); this pins the local-part invariant.
    check(
      'email_receive_addresses_shape_ck',
      sql`length(${t.address}) BETWEEN 3 AND 320
      AND ${t.address} LIKE '%@%'
      AND ${t.address} NOT LIKE '%@%@%'
      AND split_part(${t.address}, '@', 1) = ${t.localPart}`,
    ),
  ],
);

export const emailOauthSessions = pgTable(
  'email_oauth_sessions',
  {
    stateHash: text('state_hash').primaryKey(),
    provider: text('provider').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    targetConnectionUid: text('target_connection_uid'),
    encryptedCodeVerifier: text('encrypted_code_verifier').notNull(),
    ciphertextKeyId: text('ciphertext_key_id'),
    credentialVersion: integer('credential_version').notNull().default(1),
    // Generation captured when OAuth starts. Disconnect increments the
    // provider connection generation before revocation, so a late callback
    // cannot resurrect a retired grant.
    authorizationVersion: integer('authorization_version').notNull().default(1),
    redirectUri: text('redirect_uri').notNull(),
    returnTo: text('return_to').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    index('email_oauth_sessions_expiry').on(t.expiresAt),
    index('email_oauth_sessions_org_user').on(t.orgId, t.userId),
    check('email_oauth_sessions_provider_ck', sql`${t.provider} IN ('resend', 'cloudflare_email')`),
    check(
      'email_oauth_sessions_return_to_ck',
      sql`${t.returnTo} LIKE '/%' AND ${t.returnTo} NOT LIKE '//%' AND length(${t.returnTo}) <= 2048`,
    ),
    check('email_oauth_sessions_credential_version_ck', sql`${t.credentialVersion} >= 1`),
    check('email_oauth_sessions_authorization_version_ck', sql`${t.authorizationVersion} >= 1`),
  ],
);

// An OAuth callback can receive a provider grant just as a local disconnect
// retires its generation. Keep a failed compensating revoke encrypted and
// durable so an explicit workspace retry can finish the revoke.
export const emailOAuthCleanups = pgTable(
  'email_oauth_cleanups',
  {
    id: serial('id').primaryKey(),
    cleanupUid: text('cleanup_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'restrict' }),
    provider: text('provider').notNull(),
    tokenType: text('token_type').notNull(),
    encryptedToken: text('encrypted_token'),
    ciphertextKeyId: text('ciphertext_key_id'),
    status: text('status').default('revocation_failed').notNull(),
    lastError: text('last_error').notNull().default('oauth_revoke_failed'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    uniqueIndex('email_oauth_cleanups_uid_uq').on(t.cleanupUid),
    index('email_oauth_cleanups_org_status_idx').on(t.orgId, t.status),
    check('email_oauth_cleanups_provider_ck', sql`${t.provider} IN ('resend', 'cloudflare_email')`),
    check(
      'email_oauth_cleanups_token_type_ck',
      sql`${t.tokenType} IN ('refresh_token', 'access_token')`,
    ),
    check(
      'email_oauth_cleanups_status_ck',
      sql`${t.status} IN ('revocation_failed', 'disconnected')`,
    ),
    check(
      'email_oauth_cleanups_credentials_ck',
      sql`${t.status} = 'disconnected' OR ${t.encryptedToken} IS NOT NULL`,
    ),
  ],
);
