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

/**
 * Stripe v2 control-plane tables.
 *
 * These tables are intentionally additive. The legacy encrypted columns on
 * `sites` remain the compatibility source while the feature flag is off. A
 * runtime route is valid only when the ownership registry, immutable claim
 * generation, binding, and mapping all agree.
 */

export type StripeExternalAccount = {
  id?: string;
  label?: string;
};

export const stripeProviderConnections = pgTable(
  'stripe_provider_connections',
  {
    id: serial('id').primaryKey(),
    connectionUid: text('connection_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    authMode: text('auth_mode').notNull().default('api_token'),
    encryptedApiToken: text('encrypted_api_token'),
    ciphertextKeyId: text('ciphertext_key_id'),
    providerAccountFingerprint: text('provider_account_fingerprint'),
    externalAccountJson: jsonb('external_account_json').$type<StripeExternalAccount>(),
    authorizationVersion: integer('authorization_version').notNull().default(1),
    credentialVersion: integer('credential_version').notNull().default(1),
    status: text('status').notNull().default('active'),
    createdByUserId: text('created_by_user_id').references(() => user.id, { onDelete: 'set null' }),
    connectedAt: timestamp('connected_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    disconnectedAt: timestamp('disconnected_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('stripe_provider_connections_uid_uq').on(t.connectionUid),
    unique('stripe_provider_connections_org_id_uq').on(t.orgId, t.id),
    uniqueIndex('stripe_provider_connections_org_fingerprint_uq')
      .on(t.orgId, t.providerAccountFingerprint)
      .where(sql`${t.status} = 'active' AND ${t.providerAccountFingerprint} IS NOT NULL`),
    index('stripe_provider_connections_org_status_idx').on(t.orgId, t.status),
    check('stripe_provider_connections_auth_mode_ck', sql`${t.authMode} = 'api_token'`),
    check(
      'stripe_provider_connections_status_ck',
      sql`${t.status} IN ('active', 'error', 'reconnect_required', 'disconnecting', 'revocation_failed', 'disconnected')`,
    ),
    check(
      'stripe_provider_connections_active_token_ck',
      sql`${t.status} <> 'active' OR ${t.encryptedApiToken} IS NOT NULL`,
    ),
    check(
      'stripe_provider_connections_authorization_version_ck',
      sql`${t.authorizationVersion} >= 1`,
    ),
    check('stripe_provider_connections_credential_version_ck', sql`${t.credentialVersion} >= 1`),
  ],
);

export const stripeAccountOwnership = pgTable(
  'stripe_account_ownership',
  {
    id: serial('id').primaryKey(),
    providerAccountFingerprint: text('provider_account_fingerprint').notNull(),
    status: text('status').notNull().default('claimed'),
    currentClaimVersion: integer('current_claim_version'),
    claimVersion: integer('claim_version').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('stripe_account_ownership_fingerprint_uq').on(t.providerAccountFingerprint),
    index('stripe_account_ownership_status_idx').on(t.status),
    check(
      'stripe_account_ownership_status_ck',
      sql`${t.status} IN ('claimed', 'conflict', 'retired')`,
    ),
    check('stripe_account_ownership_claim_version_ck', sql`${t.claimVersion} >= 0`),
    check(
      'stripe_account_ownership_current_version_ck',
      sql`${t.currentClaimVersion} IS NULL OR ${t.currentClaimVersion} >= 1`,
    ),
    check(
      'stripe_account_ownership_claimed_current_ck',
      sql`${t.status} = 'claimed' AND ${t.currentClaimVersion} IS NOT NULL OR ${t.status} <> 'claimed' AND ${t.currentClaimVersion} IS NULL`,
    ),
  ],
);

export const stripeAccountClaimGenerations = pgTable(
  'stripe_account_claim_generations',
  {
    id: serial('id').primaryKey(),
    ownershipId: integer('ownership_id')
      .notNull()
      .references(() => stripeAccountOwnership.id, { onDelete: 'restrict' }),
    claimVersion: integer('claim_version').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    activeSiteId: integer('active_site_id').notNull(),
    status: text('status').notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    retiredAt: timestamp('retired_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    unique('stripe_claim_generation_ownership_version_uq').on(t.ownershipId, t.claimVersion),
    unique('stripe_claim_generation_org_ownership_version_uq').on(
      t.orgId,
      t.ownershipId,
      t.claimVersion,
    ),
    foreignKey({
      columns: [t.orgId, t.activeSiteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'stripe_claim_generation_org_site_fk',
    }).onDelete('restrict'),
    index('stripe_claim_generation_active_idx').on(t.ownershipId, t.status),
    check('stripe_claim_generation_version_ck', sql`${t.claimVersion} >= 1`),
    check('stripe_claim_generation_status_ck', sql`${t.status} IN ('active', 'retired')`),
  ],
);

export const stripeSiteBindings = pgTable(
  'stripe_site_bindings',
  {
    id: serial('id').primaryKey(),
    bindingUid: text('binding_uid').notNull(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id').notNull(),
    connectionId: integer('connection_id').notNull(),
    ownershipId: integer('ownership_id').notNull(),
    claimVersion: integer('claim_version').notNull(),
    encryptedWebhookSecret: text('encrypted_webhook_secret'),
    ciphertextKeyId: text('ciphertext_key_id'),
    credentialVersion: integer('credential_version').notNull().default(1),
    bindingVersion: integer('binding_version').notNull().default(1),
    role: text('role').notNull().default('primary'),
    status: text('status').notNull().default('active'),
    lastHealthCheckAt: timestamp('last_health_check_at', { withTimezone: true, mode: 'date' }),
    lastHealthStatus: text('last_health_status'),
    lastHealthError: text('last_health_error'),
    createdByUserId: text('created_by_user_id').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('stripe_site_bindings_uid_uq').on(t.bindingUid),
    unique('stripe_site_bindings_org_id_id_uq').on(t.orgId, t.id),
    uniqueIndex('stripe_site_bindings_active_site_ownership_uq')
      .on(t.siteId, t.ownershipId)
      .where(sql`${t.status} = 'active'`),
    uniqueIndex('stripe_site_bindings_active_primary_site_uq')
      .on(t.siteId)
      .where(sql`${t.status} = 'active' AND ${t.role} = 'primary'`),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'stripe_site_bindings_org_site_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.orgId, t.connectionId],
      foreignColumns: [stripeProviderConnections.orgId, stripeProviderConnections.id],
      name: 'stripe_site_bindings_org_connection_fk',
    }).onDelete('restrict'),
    foreignKey({
      columns: [t.orgId, t.ownershipId, t.claimVersion],
      foreignColumns: [
        stripeAccountClaimGenerations.orgId,
        stripeAccountClaimGenerations.ownershipId,
        stripeAccountClaimGenerations.claimVersion,
      ],
      name: 'stripe_site_bindings_org_generation_fk',
    }).onDelete('restrict'),
    check('stripe_site_bindings_status_ck', sql`${t.status} IN ('active', 'disabled', 'error')`),
    check('stripe_site_bindings_role_ck', sql`${t.role} IN ('primary', 'secondary_drain')`),
    check(
      'stripe_site_bindings_secret_ck',
      sql`${t.status} <> 'active' OR ${t.encryptedWebhookSecret} IS NOT NULL`,
    ),
    check(
      'stripe_site_bindings_version_ck',
      sql`${t.credentialVersion} >= 1 AND ${t.bindingVersion} >= 1 AND ${t.claimVersion} >= 1`,
    ),
    check(
      'stripe_site_bindings_health_ck',
      sql`${t.lastHealthStatus} IS NULL OR ${t.lastHealthStatus} IN ('ok', 'fail', 'unknown')`,
    ),
  ],
);

export const stripeAccountMappings = pgTable(
  'stripe_account_mappings',
  {
    id: serial('id').primaryKey(),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id').notNull(),
    ownershipId: integer('ownership_id').notNull(),
    claimVersion: integer('claim_version').notNull(),
    sourceKind: text('source_kind').notNull(),
    sourceUid: text('source_uid').notNull(),
    status: text('status').notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    retiredAt: timestamp('retired_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    // A source can be observed across immutable claim generations. The
    // generation is part of the identity; only one mapping for that source may
    // be active at a time (the runtime resolver enforces the status fence).
    unique('stripe_account_mapping_source_generation_uq').on(
      t.orgId,
      t.sourceKind,
      t.sourceUid,
      t.claimVersion,
    ),
    uniqueIndex('stripe_account_mapping_active_source_uq')
      .on(t.orgId, t.sourceKind, t.sourceUid)
      .where(sql`${t.status} = 'active'`),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'stripe_account_mapping_org_site_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.orgId, t.ownershipId, t.claimVersion],
      foreignColumns: [
        stripeAccountClaimGenerations.orgId,
        stripeAccountClaimGenerations.ownershipId,
        stripeAccountClaimGenerations.claimVersion,
      ],
      name: 'stripe_account_mapping_generation_fk',
    }).onDelete('restrict'),
    index('stripe_account_mapping_runtime_idx').on(t.ownershipId, t.claimVersion, t.status),
    check('stripe_account_mapping_source_kind_ck', sql`${t.sourceKind} IN ('managed', 'legacy')`),
    check('stripe_account_mapping_status_ck', sql`${t.status} IN ('active', 'retired')`),
  ],
);

export const stripeAccountClaimCandidates = pgTable(
  'stripe_account_claim_candidates',
  {
    id: serial('id').primaryKey(),
    ownershipId: integer('ownership_id')
      .notNull()
      .references(() => stripeAccountOwnership.id, { onDelete: 'cascade' }),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    siteId: integer('site_id').notNull(),
    sourceKind: text('source_kind').notNull(),
    sourceUid: text('source_uid').notNull(),
    observedClaimVersion: integer('observed_claim_version').notNull().default(0),
    status: text('status').notNull().default('pending'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    resolvedAt: timestamp('resolved_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    unique('stripe_claim_candidate_source_uq').on(
      t.ownershipId,
      t.orgId,
      t.siteId,
      t.sourceKind,
      t.sourceUid,
    ),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'stripe_claim_candidate_org_site_fk',
    }).onDelete('cascade'),
    index('stripe_claim_candidate_ownership_idx').on(t.ownershipId, t.status),
    check('stripe_claim_candidate_source_kind_ck', sql`${t.sourceKind} IN ('managed', 'legacy')`),
    check(
      'stripe_claim_candidate_status_ck',
      sql`${t.status} IN ('pending', 'selected', 'loser', 'retired')`,
    ),
    check('stripe_claim_candidate_version_ck', sql`${t.observedClaimVersion} >= 0`),
  ],
);

export const stripeAccountClaimIntents = pgTable(
  'stripe_account_claim_intents',
  {
    id: serial('id').primaryKey(),
    intentUid: text('intent_uid').notNull(),
    ownershipId: integer('ownership_id')
      .notNull()
      .references(() => stripeAccountOwnership.id, { onDelete: 'cascade' }),
    mode: text('mode').notNull(),
    expectedClaimVersion: integer('expected_claim_version').notNull(),
    sourceOrgId: text('source_org_id').references(() => organization.id, { onDelete: 'restrict' }),
    targetOrgId: text('target_org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    targetSiteId: integer('target_site_id').notNull(),
    targetCandidateId: integer('target_candidate_id'),
    candidateSetDigest: text('candidate_set_digest'),
    sourceConfirmationHash: text('source_confirmation_hash'),
    targetConfirmationHash: text('target_confirmation_hash').notNull(),
    platformConfirmationHash: text('platform_confirmation_hash'),
    status: text('status').notNull().default('pending'),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('stripe_claim_intents_uid_uq').on(t.intentUid),
    foreignKey({
      columns: [t.targetOrgId, t.targetSiteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'stripe_claim_intents_target_site_fk',
    }).onDelete('cascade'),
    index('stripe_claim_intents_expiry_idx').on(t.expiresAt, t.status),
    check('stripe_claim_intents_mode_ck', sql`${t.mode} IN ('transfer', 'resolve_conflict')`),
    check(
      'stripe_claim_intents_status_ck',
      sql`${t.status} IN ('pending', 'cancelled', 'expired', 'consumed')`,
    ),
    check('stripe_claim_intents_version_ck', sql`${t.expectedClaimVersion} >= 0`),
    check(
      'stripe_claim_intents_source_org_ck',
      sql`${t.mode} <> 'transfer' OR ${t.sourceOrgId} IS NOT NULL`,
    ),
  ],
);

/**
 * Transfer and conflict resolution is a multi-party operation. The intent
 * stores only the expected state; each candidate organization must confirm a
 * one-time, HMAC-backed token in this table before the platform executor can
 * move the ownership generation. Raw confirmation material is never stored.
 */
export const stripeAccountClaimConfirmations = pgTable(
  'stripe_account_claim_confirmations',
  {
    id: serial('id').primaryKey(),
    intentId: integer('intent_id')
      .notNull()
      .references(() => stripeAccountClaimIntents.id, { onDelete: 'restrict' }),
    orgId: text('org_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'restrict' }),
    candidateId: integer('candidate_id').references(() => stripeAccountClaimCandidates.id, {
      onDelete: 'restrict',
    }),
    role: text('role').notNull(),
    confirmationHash: text('confirmation_hash').notNull(),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true, mode: 'date' }),
    consumedAt: timestamp('consumed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('stripe_claim_confirmations_uid_uq').on(t.intentId, t.orgId, t.role, t.candidateId),
    index('stripe_claim_confirmations_intent_idx').on(t.intentId, t.role),
    check(
      'stripe_claim_confirmations_role_ck',
      sql`${t.role} IN ('source', 'target', 'candidate', 'platform')`,
    ),
    check(
      'stripe_claim_confirmations_candidate_ck',
      sql`${t.role} <> 'candidate' OR ${t.candidateId} IS NOT NULL`,
    ),
  ],
);

export const stripeWebhookEventReservations = pgTable(
  'stripe_webhook_event_reservations',
  {
    id: serial('id').primaryKey(),
    ownershipId: integer('ownership_id')
      .notNull()
      .references(() => stripeAccountOwnership.id, { onDelete: 'restrict' }),
    stripeEventId: text('stripe_event_id').notNull(),
    eventType: text('event_type'),
    status: text('status').notNull().default('processing'),
    payloadJson: jsonb('payload_json'),
    error: text('error'),
    receivedAt: timestamp('received_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    uniqueIndex('stripe_webhook_reservations_ownership_event_uq').on(
      t.ownershipId,
      t.stripeEventId,
    ),
    index('stripe_webhook_reservations_received_idx').on(t.ownershipId, t.receivedAt),
    check(
      'stripe_webhook_reservations_status_ck',
      sql`${t.status} IN ('processing', 'processed', 'ignored', 'failed')`,
    ),
  ],
);
