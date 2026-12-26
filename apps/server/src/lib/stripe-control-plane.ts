import crypto from 'node:crypto';
import Stripe from 'stripe';
import { and, desc, eq, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';

import {
  sites,
  stripeAccountClaimCandidates,
  stripeAccountClaimConfirmations,
  stripeAccountClaimGenerations,
  stripeAccountClaimIntents,
  stripeAccountMappings,
  stripeAccountOwnership,
  stripeProviderConnections,
  stripeSiteBindings,
  stripeSubscriptions,
  stripeWebhookEventReservations,
  member as baMember,
  user as baUser,
} from '@/db/schema';
import { systemDb } from '@/lib/db/tenant';
import { currentCiphertextKeyId, decrypt, encrypt } from '@/lib/crypto';
import { insertTransactionalCredentialAudit } from '@/lib/transactional-audit';
import { acquireProductIdentityLock } from './growth/identity';
import type { IntegrationErrorCode } from '@/lib/integration-control-plane/contracts';

const ACCOUNT_LOOKUP_TIMEOUT_MS = 20_000;
const CLAIM_LOCK_PREFIX = 'stripe-account:';

export class StripeControlPlaneError extends Error {
  constructor(
    public readonly code: IntegrationErrorCode,
    message: string,
    public readonly httpStatus = 400,
  ) {
    super(message);
    this.name = 'StripeControlPlaneError';
  }
}

const FIXED_MESSAGES: Partial<Record<IntegrationErrorCode, string>> = {
  credential_invalid: 'The Stripe credential is invalid.',
  integration_admin_required: 'An integration administrator must complete this action.',
  provider_binding_retired: 'The Stripe binding generation is retired.',
  provider_console_required: 'Delete or revoke the Stripe credential in the provider console.',
  stripe_account_unavailable: 'This Stripe account cannot be claimed.',
  site_binding_invalid: 'The selected Stripe binding is invalid.',
};

function fixedError(code: IntegrationErrorCode, httpStatus = 400): StripeControlPlaneError {
  return new StripeControlPlaneError(
    code,
    FIXED_MESSAGES[code] ?? 'Integration request failed.',
    httpStatus,
  );
}

function boundedSecret(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length >= 16 && value.length <= 16_384;
}

function fingerprintKey(): string {
  const key = process.env.PROVIDER_FINGERPRINT_KEY?.trim();
  if (!key || !/^[a-f0-9]{64}$/i.test(key)) throw fixedError('credential_invalid', 503);
  return key;
}

/** Raw provider account IDs never leave this module and are never persisted. */
export function stripeAccountFingerprint(accountId: string): string {
  if (!/^acct_[A-Za-z0-9]+$/.test(accountId)) throw fixedError('credential_invalid');
  return crypto.createHmac('sha256', fingerprintKey()).update(`stripe:${accountId}`).digest('hex');
}

export function stripeIntegrationV2Enabled(): boolean {
  return process.env.STRIPE_INTEGRATION_V2_ENABLED === '1';
}

function encryptRequired(value: string): string {
  const encrypted = encrypt(value);
  if (!encrypted) throw fixedError('credential_invalid', 500);
  return encrypted;
}

function decryptRequired(value: string | null, ciphertextKeyId?: string | null): string {
  const plaintext = decrypt(value, ciphertextKeyId);
  if (!plaintext) throw fixedError('credential_invalid', 500);
  return plaintext;
}

async function stripeAccountIdFromToken(apiToken: string): Promise<string> {
  if (!boundedSecret(apiToken)) throw fixedError('credential_invalid');
  try {
    // `accounts.retrieve` is the least-privilege identity probe. It does not
    // mutate provider data or consume a write quota.
    const stripe = new Stripe(apiToken.trim(), { timeout: ACCOUNT_LOOKUP_TIMEOUT_MS });
    const account = await stripe.accounts.retrieve();
    if (!account || typeof account.id !== 'string' || !/^acct_[A-Za-z0-9]+$/.test(account.id)) {
      throw new Error('account identity missing');
    }
    return account.id;
  } catch {
    throw fixedError('credential_invalid', 422);
  }
}

type Tx = any;

async function lockFingerprint(tx: Tx, fingerprint: string): Promise<void> {
  // HMAC fingerprints are bounded, secret-derived values. Advisory locking
  // serializes the absent-row insert as well as the existing-row update.
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${`${CLAIM_LOCK_PREFIX}${fingerprint}`}))`,
  );
}

async function lockedOwnership(tx: Tx, fingerprint: string) {
  const [row] = await tx
    .select()
    .from(stripeAccountOwnership)
    .where(eq(stripeAccountOwnership.providerAccountFingerprint, fingerprint))
    .for('update')
    .limit(1);
  return row ?? null;
}

async function ensureOwnership(tx: Tx, fingerprint: string) {
  let row = await lockedOwnership(tx, fingerprint);
  if (row) return row;
  const [inserted] = await tx
    .insert(stripeAccountOwnership)
    .values({
      providerAccountFingerprint: fingerprint,
      status: 'claimed',
      currentClaimVersion: 1,
      // The first claim generation is created in the same transaction as the
      // site binding/candidate. Keep the CAS counter at zero until that row
      // exists so generation one is not skipped.
      claimVersion: 0,
    })
    .returning();
  if (!inserted) throw fixedError('stripe_account_unavailable', 409);
  return inserted;
}

function accountUnavailable(): never {
  throw fixedError('stripe_account_unavailable', 409);
}

type StripeClaimActor = {
  userId?: number | null;
  baUserId: string;
  email: string;
  platformAdmin: boolean;
};

async function assertStripeClaimActor(
  tx: Tx,
  actor: StripeClaimActor,
  orgId: string | null,
  requirePlatform: boolean,
): Promise<void> {
  if (!actor.baUserId || !actor.email.trim() || (requirePlatform && !actor.platformAdmin)) {
    throw fixedError('integration_admin_required', 403);
  }
  if (requirePlatform) {
    const allowlist = (process.env.ARCOPS_PLATFORM_ADMIN_BA_IDS ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);
    const emailAllowlist = (process.env.ARCOPS_PLATFORM_ADMIN_EMAILS ?? '')
      .split(',')
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean);
    if (
      !allowlist.includes(actor.baUserId) &&
      !emailAllowlist.includes(actor.email.trim().toLowerCase())
    ) {
      throw fixedError('integration_admin_required', 403);
    }
  }
  const [authUser] = await tx
    .select({ id: baUser.id, email: baUser.email })
    .from(baUser)
    .where(eq(baUser.id, actor.baUserId))
    .for('share')
    .limit(1);
  if (!authUser || authUser.email.toLowerCase() !== actor.email.trim().toLowerCase()) {
    throw fixedError('integration_admin_required', 403);
  }
  if (!requirePlatform) {
    if (!orgId) throw fixedError('integration_admin_required', 403);
    const [membership] = await tx
      .select({ role: baMember.role })
      .from(baMember)
      .where(
        and(
          eq(baMember.organizationId, orgId),
          eq(baMember.userId, actor.baUserId),
          inArray(baMember.role, ['owner', 'admin']),
        ),
      )
      .for('share')
      .limit(1);
    if (!membership) throw fixedError('integration_admin_required', 403);
  }
}

export type StripeConnectionRow = typeof stripeProviderConnections.$inferSelect;

export async function listStripeConnections(orgId: string) {
  const rows = await systemDb
    .select()
    .from(stripeProviderConnections)
    .where(eq(stripeProviderConnections.orgId, orgId));
  return rows.map((row) => ({
    connection_uid: row.connectionUid,
    provider: 'stripe',
    auth_mode: row.authMode,
    status: row.status,
    // Account IDs and fingerprints are intentionally not returned. The UI
    // receives a stable connection label and Doctor state only.
    account: row.externalAccountJson
      ? { connected: true, label: row.externalAccountJson.label ?? null }
      : null,
    authorization_version: row.authorizationVersion,
    credential_version: row.credentialVersion,
    connected_at: row.connectedAt,
    disconnected_at: row.disconnectedAt,
  }));
}

export async function createStripeConnection(input: {
  orgId: string;
  apiToken: string;
  createdByUserId?: string | null;
  actor: { userId?: number | null; email: string };
}): Promise<StripeConnectionRow> {
  const accountId = await stripeAccountIdFromToken(input.apiToken);
  const fingerprint = stripeAccountFingerprint(accountId);
  const encryptedApiToken = encryptRequired(input.apiToken.trim());

  return systemDb.transaction(async (tx) => {
    await lockFingerprint(tx, fingerprint);
    const ownership = await lockedOwnership(tx, fingerprint);
    if (ownership?.status === 'retired' || ownership?.status === 'conflict') accountUnavailable();
    if (ownership?.status === 'claimed') {
      const [generation] = await tx
        .select({ orgId: stripeAccountClaimGenerations.orgId })
        .from(stripeAccountClaimGenerations)
        .where(
          and(
            eq(stripeAccountClaimGenerations.ownershipId, ownership.id),
            eq(stripeAccountClaimGenerations.claimVersion, ownership.currentClaimVersion!),
            eq(stripeAccountClaimGenerations.status, 'active'),
          ),
        )
        .limit(1);
      if (generation && generation.orgId !== input.orgId) accountUnavailable();
    }

    const [existing] = await tx
      .select()
      .from(stripeProviderConnections)
      .where(
        and(
          eq(stripeProviderConnections.orgId, input.orgId),
          eq(stripeProviderConnections.providerAccountFingerprint, fingerprint),
          eq(stripeProviderConnections.status, 'active'),
        ),
      )
      .limit(1);
    if (existing) return existing;

    const [row] = await tx
      .insert(stripeProviderConnections)
      .values({
        connectionUid: `stripe_${crypto.randomUUID().replaceAll('-', '')}`,
        orgId: input.orgId,
        authMode: 'api_token',
        encryptedApiToken,
        ciphertextKeyId: currentCiphertextKeyId(),
        providerAccountFingerprint: fingerprint,
        externalAccountJson: { label: 'Stripe account' },
        status: 'active',
        createdByUserId: input.createdByUserId ?? null,
      })
      .returning();
    if (!row) throw fixedError('credential_invalid', 500);
    await insertTransactionalCredentialAudit(tx, {
      auditScope: 'tenant',
      orgId: input.orgId,
      actor: input.actor,
      action: 'stripe.connection_created',
      targetType: 'stripe_provider_connection',
      targetId: row.connectionUid,
    });
    return row;
  });
}

/**
 * Prepare the target side of an explicit platform transfer. A target cannot
 * use the ordinary connection-create path while the global ownership is still
 * claimed by the source organization; this narrow internal operation is the
 * only exception, and it is reachable only after the source has disabled all
 * active routes. The new connection is inert until the transfer intent's
 * platform executor creates the next claim generation and binding.
 */
export async function createStripeTransferCandidateConnection(input: {
  ownershipId: number;
  orgId: string;
  siteId: number;
  apiToken: string;
  createdByUserId?: string | null;
  actor: StripeClaimActor;
  /** Internal test seam; production callers always use the real Stripe probe. */
  identityProbe?: (apiToken: string) => Promise<string>;
}): Promise<StripeConnectionRow> {
  const accountId = await (input.identityProbe ?? stripeAccountIdFromToken)(input.apiToken);
  const fingerprint = stripeAccountFingerprint(accountId);
  const encryptedApiToken = encryptRequired(input.apiToken.trim());

  return systemDb.transaction(async (tx) => {
    await assertStripeClaimActor(tx, input.actor, input.orgId, false);
    const [site] = await tx
      .select({ id: sites.id, orgId: sites.orgId })
      .from(sites)
      .where(
        and(eq(sites.id, input.siteId), eq(sites.orgId, input.orgId), isNull(sites.archivedAt)),
      )
      .for('update')
      .limit(1);
    if (!site) throw fixedError('site_binding_invalid', 404);
    await lockFingerprint(tx, fingerprint);
    const [ownership] = await tx
      .select()
      .from(stripeAccountOwnership)
      .where(eq(stripeAccountOwnership.id, input.ownershipId))
      .for('update')
      .limit(1);
    if (
      !ownership ||
      ownership.providerAccountFingerprint !== fingerprint ||
      ownership.status !== 'claimed'
    ) {
      accountUnavailable();
    }
    const generation = await activeGeneration(tx, ownership.id, ownership.currentClaimVersion ?? 0);
    if (!generation || generation.orgId === input.orgId) accountUnavailable();
    const [sourceCandidate] = await tx
      .select({ id: stripeAccountClaimCandidates.id })
      .from(stripeAccountClaimCandidates)
      .where(
        and(
          eq(stripeAccountClaimCandidates.ownershipId, ownership.id),
          eq(stripeAccountClaimCandidates.orgId, generation.orgId),
          eq(stripeAccountClaimCandidates.sourceKind, 'managed'),
          inArray(stripeAccountClaimCandidates.status, ['pending', 'selected']),
        ),
      )
      .limit(1);
    if (!sourceCandidate) accountUnavailable();
    const [activeBinding] = await tx
      .select({ id: stripeSiteBindings.id })
      .from(stripeSiteBindings)
      .where(
        and(
          eq(stripeSiteBindings.ownershipId, ownership.id),
          eq(stripeSiteBindings.status, 'active'),
        ),
      )
      .for('update')
      .limit(1);
    if (activeBinding) accountUnavailable();
    const [existing] = await tx
      .select()
      .from(stripeProviderConnections)
      .where(
        and(
          eq(stripeProviderConnections.orgId, input.orgId),
          eq(stripeProviderConnections.providerAccountFingerprint, fingerprint),
          eq(stripeProviderConnections.status, 'active'),
        ),
      )
      .limit(1);
    let row = existing ?? null;
    if (!row) {
      const connectionUid = `stripe_${crypto.randomUUID().replaceAll('-', '')}`;
      const [created] = await tx
        .insert(stripeProviderConnections)
        .values({
          connectionUid,
          orgId: input.orgId,
          authMode: 'api_token',
          encryptedApiToken,
          ciphertextKeyId: currentCiphertextKeyId(),
          providerAccountFingerprint: fingerprint,
          externalAccountJson: { label: 'Stripe account' },
          status: 'active',
          createdByUserId: input.createdByUserId ?? null,
        })
        .returning();
      if (!created) throw fixedError('credential_invalid', 500);
      row = created;
    }
    await tx
      .insert(stripeAccountClaimCandidates)
      .values({
        ownershipId: ownership.id,
        orgId: input.orgId,
        siteId: input.siteId,
        sourceKind: 'managed',
        sourceUid: row.connectionUid,
        observedClaimVersion: ownership.claimVersion,
        status: 'pending',
      })
      .onConflictDoUpdate({
        target: [
          stripeAccountClaimCandidates.ownershipId,
          stripeAccountClaimCandidates.orgId,
          stripeAccountClaimCandidates.siteId,
          stripeAccountClaimCandidates.sourceKind,
          stripeAccountClaimCandidates.sourceUid,
        ],
        set: { observedClaimVersion: ownership.claimVersion, status: 'pending', resolvedAt: null },
      });
    if (!existing) {
      await insertTransactionalCredentialAudit(tx, {
        auditScope: 'tenant',
        orgId: input.orgId,
        actor: input.actor,
        action: 'stripe.transfer_target_connection_created',
        targetType: 'stripe_provider_connection',
        targetId: row.connectionUid,
        siteId: input.siteId,
      });
    }
    return row;
  });
}

export type StripeBindingRole = 'primary' | 'secondary_drain';

export type StripeRuntimeRoute = {
  source: 'managed' | 'legacy_observed';
  role?: StripeBindingRole;
  siteId: number;
  orgId: string;
  connectionId: number;
  connectionUid: string;
  bindingId: number;
  bindingUid: string;
  ownershipId: number;
  claimVersion: number;
  bindingVersion: number;
  authorizationVersion: number;
  credentialVersion: number;
  apiKey: string;
  webhookSecret: string;
};

async function activeGeneration(tx: Tx, ownershipId: number, claimVersion: number) {
  const [generation] = await tx
    .select()
    .from(stripeAccountClaimGenerations)
    .where(
      and(
        eq(stripeAccountClaimGenerations.ownershipId, ownershipId),
        eq(stripeAccountClaimGenerations.claimVersion, claimVersion),
        eq(stripeAccountClaimGenerations.status, 'active'),
      ),
    )
    .limit(1);
  return generation ?? null;
}

export async function resolveStripeRuntimeRoutesForSite(
  siteId: number,
): Promise<StripeRuntimeRoute[]> {
  if (!stripeIntegrationV2Enabled()) return [];
  const rows = await systemDb
    .select({
      siteId: sites.id,
      orgId: sites.orgId,
      connectionId: stripeProviderConnections.id,
      connectionUid: stripeProviderConnections.connectionUid,
      encryptedApiToken: stripeProviderConnections.encryptedApiToken,
      encryptedApiTokenCiphertextKeyId: stripeProviderConnections.ciphertextKeyId,
      authorizationVersion: stripeProviderConnections.authorizationVersion,
      credentialVersion: stripeProviderConnections.credentialVersion,
      bindingId: stripeSiteBindings.id,
      bindingUid: stripeSiteBindings.bindingUid,
      bindingRole: stripeSiteBindings.role,
      ownershipId: stripeSiteBindings.ownershipId,
      claimVersion: stripeSiteBindings.claimVersion,
      bindingVersion: stripeSiteBindings.bindingVersion,
      encryptedWebhookSecret: stripeSiteBindings.encryptedWebhookSecret,
      encryptedWebhookSecretCiphertextKeyId: stripeSiteBindings.ciphertextKeyId,
    })
    .from(sites)
    .innerJoin(
      stripeSiteBindings,
      and(
        eq(stripeSiteBindings.siteId, sites.id),
        eq(stripeSiteBindings.orgId, sites.orgId),
        eq(stripeSiteBindings.status, 'active'),
      ),
    )
    .innerJoin(
      stripeProviderConnections,
      and(
        eq(stripeProviderConnections.id, stripeSiteBindings.connectionId),
        eq(stripeProviderConnections.orgId, sites.orgId),
        eq(stripeProviderConnections.status, 'active'),
      ),
    )
    .innerJoin(
      stripeAccountOwnership,
      and(
        eq(stripeAccountOwnership.id, stripeSiteBindings.ownershipId),
        eq(stripeAccountOwnership.status, 'claimed'),
        eq(stripeAccountOwnership.currentClaimVersion, stripeSiteBindings.claimVersion),
      ),
    )
    .innerJoin(
      stripeAccountClaimGenerations,
      and(
        eq(stripeAccountClaimGenerations.ownershipId, stripeSiteBindings.ownershipId),
        eq(stripeAccountClaimGenerations.claimVersion, stripeSiteBindings.claimVersion),
        eq(stripeAccountClaimGenerations.orgId, sites.orgId),
        eq(stripeAccountClaimGenerations.activeSiteId, sites.id),
        eq(stripeAccountClaimGenerations.status, 'active'),
      ),
    )
    .innerJoin(
      stripeAccountMappings,
      and(
        eq(stripeAccountMappings.orgId, sites.orgId),
        eq(stripeAccountMappings.siteId, sites.id),
        eq(stripeAccountMappings.ownershipId, stripeSiteBindings.ownershipId),
        eq(stripeAccountMappings.claimVersion, stripeSiteBindings.claimVersion),
        eq(stripeAccountMappings.sourceKind, 'managed'),
        eq(stripeAccountMappings.sourceUid, stripeProviderConnections.connectionUid),
        eq(stripeAccountMappings.status, 'active'),
      ),
    )
    .where(eq(sites.id, siteId))
    .orderBy(
      sql`CASE WHEN ${stripeSiteBindings.role} = 'primary' THEN 0 ELSE 1 END`,
      stripeSiteBindings.id,
    );

  const managedRoutes: StripeRuntimeRoute[] = [];
  for (const row of rows) {
    if (row.encryptedApiToken && row.encryptedWebhookSecret) {
      const apiKey = decrypt(row.encryptedApiToken, row.encryptedApiTokenCiphertextKeyId);
      const webhookSecret = decrypt(
        row.encryptedWebhookSecret,
        row.encryptedWebhookSecretCiphertextKeyId,
      );
      if (!apiKey || !webhookSecret) {
        console.error('[stripe-control-plane] skipping undecryptable stripe binding route', {
          siteId: row.siteId,
          bindingUid: row.bindingUid,
          ownershipId: row.ownershipId,
        });
        continue;
      }
      managedRoutes.push({
        source: 'managed',
        role: row.bindingRole === 'secondary_drain' ? 'secondary_drain' : 'primary',
        siteId: row.siteId,
        orgId: row.orgId,
        connectionId: row.connectionId,
        connectionUid: row.connectionUid,
        bindingId: row.bindingId,
        bindingUid: row.bindingUid,
        ownershipId: row.ownershipId,
        claimVersion: row.claimVersion,
        bindingVersion: row.bindingVersion,
        authorizationVersion: row.authorizationVersion,
        credentialVersion: row.credentialVersion,
        apiKey,
        webhookSecret,
      });
    }
  }

  // Dual-read compatibility: a legacy site that passed the explicit
  // preflight has a tenant-scoped legacy mapping and an active claim
  // generation, without yet migrating to a managed primary binding. Keep it
  // active alongside any `secondary_drain` managed bindings instead of
  // dropping the legacy primary route when a drain account is added.
  const [legacy] = await systemDb
    .select({
      siteId: sites.id,
      orgId: sites.orgId,
      stripeSecretKey: sites.stripeSecretKey,
      stripeWebhookSecret: sites.stripeWebhookSecret,
      stripeSecretKeyCiphertextKeyId: sites.stripeSecretKeyCiphertextKeyId,
      stripeWebhookSecretCiphertextKeyId: sites.stripeWebhookSecretCiphertextKeyId,
      ownershipId: stripeAccountMappings.ownershipId,
      claimVersion: stripeAccountMappings.claimVersion,
    })
    .from(sites)
    .innerJoin(
      stripeAccountMappings,
      and(
        eq(stripeAccountMappings.orgId, sites.orgId),
        eq(stripeAccountMappings.siteId, sites.id),
        eq(stripeAccountMappings.sourceKind, 'legacy'),
        eq(stripeAccountMappings.sourceUid, `legacy-site-${siteId}`),
        eq(stripeAccountMappings.status, 'active'),
      ),
    )
    .innerJoin(
      stripeAccountOwnership,
      and(
        eq(stripeAccountOwnership.id, stripeAccountMappings.ownershipId),
        eq(stripeAccountOwnership.status, 'claimed'),
        eq(stripeAccountOwnership.currentClaimVersion, stripeAccountMappings.claimVersion),
      ),
    )
    .innerJoin(
      stripeAccountClaimGenerations,
      and(
        eq(stripeAccountClaimGenerations.ownershipId, stripeAccountMappings.ownershipId),
        eq(stripeAccountClaimGenerations.claimVersion, stripeAccountMappings.claimVersion),
        eq(stripeAccountClaimGenerations.orgId, sites.orgId),
        eq(stripeAccountClaimGenerations.activeSiteId, sites.id),
        eq(stripeAccountClaimGenerations.status, 'active'),
      ),
    )
    .where(eq(sites.id, siteId))
    .limit(1);
  if (
    !legacy ||
    !legacy.stripeSecretKey ||
    !legacy.stripeWebhookSecret ||
    managedRoutes.some((r) => r.ownershipId === legacy.ownershipId)
  ) {
    return managedRoutes;
  }
  const legacyApiKey = decrypt(legacy.stripeSecretKey, legacy.stripeSecretKeyCiphertextKeyId);
  const legacyWebhookSecret = decrypt(
    legacy.stripeWebhookSecret,
    legacy.stripeWebhookSecretCiphertextKeyId,
  );
  if (!legacyApiKey || !legacyWebhookSecret) {
    console.error('[stripe-control-plane] skipping undecryptable legacy stripe route', {
      siteId: legacy.siteId,
      ownershipId: legacy.ownershipId,
    });
    return managedRoutes;
  }
  const legacyRoute: StripeRuntimeRoute = {
    source: 'legacy_observed',
    role: 'primary',
    siteId: legacy.siteId,
    orgId: legacy.orgId,
    connectionId: 0,
    connectionUid: `legacy-site-${siteId}`,
    bindingId: 0,
    bindingUid: `legacy-site-${siteId}`,
    ownershipId: legacy.ownershipId,
    claimVersion: legacy.claimVersion,
    bindingVersion: legacy.claimVersion,
    authorizationVersion: legacy.claimVersion,
    credentialVersion: 1,
    apiKey: legacyApiKey,
    webhookSecret: legacyWebhookSecret,
  };
  const primaryManaged = managedRoutes.filter((r) => r.role === 'primary');
  const secondaryManaged = managedRoutes.filter((r) => r.role !== 'primary');
  return [...primaryManaged, legacyRoute, ...secondaryManaged];
}

export async function resolveStripeRuntimeRoute(
  siteId: number,
): Promise<StripeRuntimeRoute | null> {
  const routes = await resolveStripeRuntimeRoutesForSite(siteId);
  return routes[0] ?? null;
}

export async function bindStripeSite(input: {
  orgId: string;
  siteId: number;
  connectionUid: string;
  webhookSecret: string;
  role?: StripeBindingRole;
  createdByUserId?: string | null;
  actor: { userId?: number | null; email: string };
}): Promise<{ bindingUid: string; claimVersion: number; role: StripeBindingRole }> {
  const role: StripeBindingRole = input.role ?? 'primary';
  if (role !== 'primary' && role !== 'secondary_drain') {
    throw fixedError('site_binding_invalid', 422);
  }
  if (!boundedSecret(input.webhookSecret)) throw fixedError('credential_invalid');
  return systemDb.transaction(async (tx) => {
    const [site] = await tx
      .select({ id: sites.id, orgId: sites.orgId })
      .from(sites)
      .where(
        and(eq(sites.id, input.siteId), eq(sites.orgId, input.orgId), isNull(sites.archivedAt)),
      )
      .for('update')
      .limit(1);
    if (!site) throw fixedError('site_binding_invalid', 404);
    const [connectionRef] = await tx
      .select({
        id: stripeProviderConnections.id,
        providerAccountFingerprint: stripeProviderConnections.providerAccountFingerprint,
      })
      .from(stripeProviderConnections)
      .where(
        and(
          eq(stripeProviderConnections.orgId, input.orgId),
          eq(stripeProviderConnections.connectionUid, input.connectionUid),
          eq(stripeProviderConnections.status, 'active'),
        ),
      )
      .limit(1);
    if (!connectionRef || !connectionRef.providerAccountFingerprint)
      throw fixedError('site_binding_invalid', 404);

    await lockFingerprint(tx, connectionRef.providerAccountFingerprint);
    const [legacyMapping] = await tx
      .select({
        id: stripeAccountMappings.id,
        providerAccountFingerprint: stripeAccountOwnership.providerAccountFingerprint,
      })
      .from(stripeAccountMappings)
      .innerJoin(
        stripeAccountOwnership,
        eq(stripeAccountOwnership.id, stripeAccountMappings.ownershipId),
      )
      .where(
        and(
          eq(stripeAccountMappings.orgId, input.orgId),
          eq(stripeAccountMappings.siteId, input.siteId),
          eq(stripeAccountMappings.sourceKind, 'legacy'),
          eq(stripeAccountMappings.status, 'active'),
        ),
      )
      .for('update')
      .limit(1);
    if (
      role === 'primary' &&
      legacyMapping &&
      legacyMapping.providerAccountFingerprint !== connectionRef.providerAccountFingerprint
    ) {
      // A legacy route is already claiming a different Stripe account. Do not
      // create a second active claim generation on primary; replacement needs the
      // explicit conflict/transfer flow with provider identity confirmation.
      throw fixedError('stripe_account_unavailable', 409);
    }

    // Check active managed bindings on this site:
    // - rebinding the same Stripe account updates its binding (and optionally role)
    // - binding a second Stripe account requires role='secondary_drain' so the
    //   primary account cannot be silently swapped without explicit transfer.
    const activeManagedBindings = await tx
      .select({
        id: stripeSiteBindings.id,
        role: stripeSiteBindings.role,
        providerAccountFingerprint: stripeAccountOwnership.providerAccountFingerprint,
      })
      .from(stripeSiteBindings)
      .innerJoin(
        stripeAccountOwnership,
        eq(stripeAccountOwnership.id, stripeSiteBindings.ownershipId),
      )
      .where(
        and(
          eq(stripeSiteBindings.orgId, input.orgId),
          eq(stripeSiteBindings.siteId, input.siteId),
          eq(stripeSiteBindings.status, 'active'),
        ),
      )
      .for('update');
    const managedBinding = activeManagedBindings.find(
      (b) => b.providerAccountFingerprint === connectionRef.providerAccountFingerprint,
    );
    const otherPrimaryBinding = activeManagedBindings.find(
      (b) =>
        b.role === 'primary' &&
        b.providerAccountFingerprint !== connectionRef.providerAccountFingerprint,
    );
    if (role === 'primary' && otherPrimaryBinding) {
      throw fixedError('stripe_account_unavailable', 409);
    }

    const ownership = await ensureOwnership(tx, connectionRef.providerAccountFingerprint);
    // Lock and re-verify the provider connection after fingerprint/ownership
    // locks so bindStripeSite shares the exact sites -> fingerprint ->
    // ownership -> connection lock order as prepareStripeClaimTransfer.
    const [connection] = await tx
      .select()
      .from(stripeProviderConnections)
      .where(
        and(
          eq(stripeProviderConnections.id, connectionRef.id),
          eq(stripeProviderConnections.orgId, input.orgId),
          eq(stripeProviderConnections.connectionUid, input.connectionUid),
          eq(stripeProviderConnections.status, 'active'),
          eq(
            stripeProviderConnections.providerAccountFingerprint,
            connectionRef.providerAccountFingerprint,
          ),
        ),
      )
      .for('update')
      .limit(1);
    if (!connection) throw fixedError('site_binding_invalid', 404);
    if (ownership.status === 'retired' || ownership.status === 'conflict') accountUnavailable();

    let generation = await activeGeneration(tx, ownership.id, ownership.currentClaimVersion!);
    if (
      generation &&
      (generation.orgId !== input.orgId || generation.activeSiteId !== input.siteId)
    ) {
      accountUnavailable();
    }
    if (!generation) {
      const claimVersion = Math.max(1, ownership.claimVersion + 1);
      const [created] = await tx
        .insert(stripeAccountClaimGenerations)
        .values({
          ownershipId: ownership.id,
          claimVersion,
          orgId: input.orgId,
          activeSiteId: input.siteId,
          status: 'active',
        })
        .returning();
      if (!created) throw fixedError('stripe_account_unavailable', 409);
      generation = created;
      await tx
        .update(stripeAccountOwnership)
        .set({
          status: 'claimed',
          currentClaimVersion: claimVersion,
          claimVersion,
          updatedAt: new Date(),
        })
        .where(eq(stripeAccountOwnership.id, ownership.id));
    }

    const encryptedWebhookSecret = encryptRequired(input.webhookSecret.trim());
    const existing = managedBinding ? [{ id: managedBinding.id }] : [];
    if (
      legacyMapping &&
      legacyMapping.providerAccountFingerprint === connectionRef.providerAccountFingerprint
    ) {
      // Same-account migration is safe and fully atomic: retire the observed
      // legacy source before making the managed mapping active.
      await tx
        .update(stripeAccountMappings)
        .set({ status: 'retired', retiredAt: new Date() })
        .where(eq(stripeAccountMappings.id, legacyMapping.id));
    }
    if (existing.length > 0) {
      await tx
        .update(stripeSiteBindings)
        .set({
          connectionId: connection.id,
          ownershipId: ownership.id,
          claimVersion: generation.claimVersion,
          role,
          encryptedWebhookSecret,
          ciphertextKeyId: currentCiphertextKeyId(),
          credentialVersion: sql`${stripeSiteBindings.credentialVersion} + 1`,
          bindingVersion: sql`${stripeSiteBindings.bindingVersion} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(stripeSiteBindings.id, existing[0].id));
      await tx
        .update(stripeAccountMappings)
        .set({ status: 'retired', retiredAt: new Date() })
        .where(
          and(
            eq(stripeAccountMappings.orgId, input.orgId),
            eq(stripeAccountMappings.siteId, input.siteId),
            eq(stripeAccountMappings.ownershipId, ownership.id),
            eq(stripeAccountMappings.status, 'active'),
          ),
        );
      await tx
        .insert(stripeAccountMappings)
        .values({
          orgId: input.orgId,
          siteId: input.siteId,
          ownershipId: ownership.id,
          claimVersion: generation.claimVersion,
          sourceKind: 'managed',
          sourceUid: input.connectionUid,
          status: 'active',
        })
        .onConflictDoUpdate({
          target: [
            stripeAccountMappings.orgId,
            stripeAccountMappings.sourceKind,
            stripeAccountMappings.sourceUid,
            stripeAccountMappings.claimVersion,
          ],
          set: {
            siteId: input.siteId,
            ownershipId: ownership.id,
            claimVersion: generation.claimVersion,
            status: 'active',
            retiredAt: null,
          },
        });
      await insertTransactionalCredentialAudit(tx, {
        auditScope: 'tenant',
        orgId: input.orgId,
        actor: input.actor,
        action: 'stripe.binding_rotated',
        targetType: 'stripe_site_binding',
        targetId: existing[0].id,
        siteId: input.siteId,
      });
      return {
        bindingUid: (
          await tx
            .select({ uid: stripeSiteBindings.bindingUid })
            .from(stripeSiteBindings)
            .where(eq(stripeSiteBindings.id, existing[0].id))
            .limit(1)
        )[0].uid,
        claimVersion: generation.claimVersion,
        role,
      };
    }

    const bindingUid = `stripe_binding_${crypto.randomUUID().replaceAll('-', '')}`;
    await tx.insert(stripeSiteBindings).values({
      bindingUid,
      orgId: input.orgId,
      siteId: input.siteId,
      connectionId: connection.id,
      ownershipId: ownership.id,
      claimVersion: generation.claimVersion,
      role,
      encryptedWebhookSecret,
      ciphertextKeyId: currentCiphertextKeyId(),
      status: 'active',
      createdByUserId: input.createdByUserId ?? null,
    });
    await tx
      .insert(stripeAccountMappings)
      .values({
        orgId: input.orgId,
        siteId: input.siteId,
        ownershipId: ownership.id,
        claimVersion: generation.claimVersion,
        sourceKind: 'managed',
        sourceUid: input.connectionUid,
        status: 'active',
      })
      .onConflictDoUpdate({
        target: [
          stripeAccountMappings.orgId,
          stripeAccountMappings.sourceKind,
          stripeAccountMappings.sourceUid,
          stripeAccountMappings.claimVersion,
        ],
        set: {
          siteId: input.siteId,
          ownershipId: ownership.id,
          claimVersion: generation.claimVersion,
          status: 'active',
          retiredAt: null,
        },
      });
    await insertTransactionalCredentialAudit(tx, {
      auditScope: 'tenant',
      orgId: input.orgId,
      actor: input.actor,
      action: 'stripe.binding_created',
      targetType: 'stripe_site_binding',
      targetId: bindingUid,
      siteId: input.siteId,
    });
    return { bindingUid, claimVersion: generation.claimVersion, role };
  });
}

export async function disconnectStripeSite(input: {
  orgId: string;
  siteId: number;
  bindingUid?: string;
  actor: { userId?: number | null; email: string };
}): Promise<{ providerConsoleRequired: true }> {
  let targetBindingUid: string | undefined;
  if (input.bindingUid !== undefined) {
    const trimmed = input.bindingUid.trim();
    if (!trimmed) throw fixedError('site_binding_invalid', 422);
    targetBindingUid = trimmed;
  }
  return systemDb.transaction(async (tx) => {
    const [site] = await tx
      .select({ id: sites.id })
      .from(sites)
      .where(and(eq(sites.id, input.siteId), eq(sites.orgId, input.orgId)))
      .for('update')
      .limit(1);
    if (!site) throw fixedError('site_binding_invalid', 404);
    const [bindingRef] = await tx
      .select({
        id: stripeSiteBindings.id,
        ownershipId: stripeSiteBindings.ownershipId,
      })
      .from(stripeSiteBindings)
      .where(
        and(
          eq(stripeSiteBindings.orgId, input.orgId),
          eq(stripeSiteBindings.siteId, input.siteId),
          eq(stripeSiteBindings.status, 'active'),
          ...(targetBindingUid !== undefined
            ? [eq(stripeSiteBindings.bindingUid, targetBindingUid)]
            : [eq(stripeSiteBindings.role, 'primary')]),
        ),
      )
      .orderBy(stripeSiteBindings.id)
      .limit(1);
    if (!bindingRef) throw fixedError('site_binding_invalid', 404);
    const [ownership] = await tx
      .select()
      .from(stripeAccountOwnership)
      .where(eq(stripeAccountOwnership.id, bindingRef.ownershipId))
      .for('update')
      .limit(1);
    if (!ownership) throw fixedError('provider_binding_retired', 409);
    const [binding] = await tx
      .select()
      .from(stripeSiteBindings)
      .where(
        and(
          eq(stripeSiteBindings.id, bindingRef.id),
          eq(stripeSiteBindings.orgId, input.orgId),
          eq(stripeSiteBindings.siteId, input.siteId),
          eq(stripeSiteBindings.ownershipId, ownership.id),
          eq(stripeSiteBindings.status, 'active'),
        ),
      )
      .for('update')
      .limit(1);
    if (!binding) throw fixedError('site_binding_invalid', 404);
    await tx
      .update(stripeSiteBindings)
      .set({
        status: 'disabled',
        bindingVersion: sql`${stripeSiteBindings.bindingVersion} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(stripeSiteBindings.id, binding.id));
    await tx
      .update(stripeAccountMappings)
      .set({ status: 'retired', retiredAt: new Date() })
      .where(
        and(
          eq(stripeAccountMappings.orgId, input.orgId),
          eq(stripeAccountMappings.siteId, input.siteId),
          eq(stripeAccountMappings.ownershipId, ownership.id),
          eq(stripeAccountMappings.status, 'active'),
        ),
      );
    await tx
      .update(stripeProviderConnections)
      .set({
        status: 'disconnected',
        encryptedApiToken: null,
        ciphertextKeyId: null,
        authorizationVersion: sql`${stripeProviderConnections.authorizationVersion} + 1`,
        credentialVersion: sql`${stripeProviderConnections.credentialVersion} + 1`,
        disconnectedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(stripeProviderConnections.id, binding.connectionId));
    await tx
      .update(stripeAccountClaimGenerations)
      .set({ status: 'retired', retiredAt: new Date() })
      .where(
        and(
          eq(stripeAccountClaimGenerations.ownershipId, ownership.id),
          eq(stripeAccountClaimGenerations.claimVersion, binding.claimVersion),
          eq(stripeAccountClaimGenerations.status, 'active'),
        ),
      );
    // A retired fingerprint is a permanent tombstone. Arcops never calls a
    // Stripe revoke endpoint for API-token auth; the Doctor returns guidance.
    await tx
      .update(stripeAccountOwnership)
      .set({ status: 'retired', currentClaimVersion: null, updatedAt: new Date() })
      .where(eq(stripeAccountOwnership.id, ownership.id));
    // Immediately detach open subscriptions belonging to this disconnected
    // ownership so partial unbinds stop counting stale MRR even before reconcile
    // or with read-time ownership scoping disabled.
    await tx
      .update(stripeSubscriptions)
      .set({ status: 'detached', updatedAt: sql`now()` })
      .where(
        and(
          eq(stripeSubscriptions.siteId, input.siteId),
          eq(stripeSubscriptions.ownershipId, ownership.id),
          inArray(stripeSubscriptions.status, [
            'active',
            'past_due',
            'trialing',
            'unpaid',
            'incomplete',
            'paused',
          ]),
        ),
      );
    await insertTransactionalCredentialAudit(tx, {
      auditScope: 'tenant',
      orgId: input.orgId,
      actor: input.actor,
      action: 'stripe.binding_disconnected',
      targetType: 'stripe_site_binding',
      targetId: binding.bindingUid,
      siteId: input.siteId,
      metadata: { provider_revoke: 'provider_console_required', auth_mode: 'api_token' },
    });
    return { providerConsoleRequired: true as const };
  });
}

export async function stripeDoctor(siteId: number) {
  if (!stripeIntegrationV2Enabled()) {
    return {
      provider: 'stripe',
      enabled: false,
      grant_uid: null,
      grant_status: 'not_connected',
      binding_status: 'unconfigured',
      effective_route: { status: 'unconfigured', source: 'none' },
      checks: [{ code: 'stripe_integration_disabled', status: 'warn' }],
      versions: null,
    };
  }
  const runtimeRoute = await resolveStripeRuntimeRoute(siteId);
  if (runtimeRoute?.source === 'legacy_observed') {
    return {
      provider: 'stripe',
      enabled: true,
      grant_uid: null,
      grant_status: 'active',
      binding_status: 'active',
      effective_route: { status: 'active' as const, source: 'legacy_observed' as const },
      checks: [
        { code: 'grant_validity', status: 'pass' as const },
        { code: 'binding_ownership', status: 'pass' as const },
        {
          code: 'provider_revoke',
          status: 'warn' as const,
          remediation: 'provider_console_required',
        },
      ],
      versions: {
        binding: runtimeRoute.bindingVersion,
        claim: runtimeRoute.claimVersion,
        current_claim: runtimeRoute.claimVersion,
      },
    };
  }
  if (runtimeRoute?.source === 'managed') {
    // The resolver is the authoritative runtime route. Do not read a loose
    // historical binding row for the selected grant or versions: a disabled
    // or superseded row may still exist beside the active generation.
    return {
      provider: 'stripe',
      enabled: true,
      grant_uid: runtimeRoute.connectionUid,
      grant_status: 'active',
      binding_status: 'active',
      effective_route: { status: 'active' as const, source: 'managed' as const },
      checks: [
        { code: 'grant_validity', status: 'pass' as const },
        { code: 'binding_ownership', status: 'pass' as const },
        {
          code: 'provider_revoke',
          status: 'warn' as const,
          remediation: 'provider_console_required',
        },
      ],
      versions: {
        binding: runtimeRoute.bindingVersion,
        claim: runtimeRoute.claimVersion,
        current_claim: runtimeRoute.claimVersion,
      },
    };
  }
  const [row] = await systemDb
    .select({
      siteId: sites.id,
      bindingStatus: stripeSiteBindings.status,
      bindingVersion: stripeSiteBindings.bindingVersion,
      connectionUid: stripeProviderConnections.connectionUid,
      connectionStatus: stripeProviderConnections.status,
      ownershipStatus: stripeAccountOwnership.status,
      claimVersion: stripeSiteBindings.claimVersion,
      currentClaimVersion: stripeAccountOwnership.currentClaimVersion,
      mappingStatus: stripeAccountMappings.status,
    })
    .from(sites)
    .leftJoin(
      stripeSiteBindings,
      and(eq(stripeSiteBindings.siteId, sites.id), eq(stripeSiteBindings.orgId, sites.orgId)),
    )
    .leftJoin(
      stripeProviderConnections,
      and(
        eq(stripeProviderConnections.id, stripeSiteBindings.connectionId),
        eq(stripeProviderConnections.orgId, sites.orgId),
      ),
    )
    .leftJoin(stripeAccountOwnership, eq(stripeAccountOwnership.id, stripeSiteBindings.ownershipId))
    .leftJoin(
      stripeAccountMappings,
      and(
        eq(stripeAccountMappings.siteId, sites.id),
        eq(stripeAccountMappings.orgId, sites.orgId),
        eq(stripeAccountMappings.status, 'active'),
      ),
    )
    .where(eq(sites.id, siteId))
    .orderBy(
      sql`CASE WHEN ${stripeSiteBindings.role} = 'primary' THEN 0 ELSE 1 END`,
      stripeSiteBindings.id,
    )
    .limit(1);
  const active = runtimeRoute?.source === 'managed';
  return {
    provider: 'stripe',
    enabled: true,
    grant_uid: row?.connectionUid ?? runtimeRoute?.connectionUid ?? null,
    grant_status: row?.connectionStatus ?? 'not_connected',
    binding_status: row?.bindingStatus ?? 'unconfigured',
    effective_route: {
      status: active ? 'active' : 'unconfigured',
      source: active ? 'managed' : 'none',
    },
    checks: [
      { code: 'grant_validity', status: row?.connectionStatus === 'active' ? 'pass' : 'fail' },
      { code: 'binding_ownership', status: active ? 'pass' : 'fail' },
      { code: 'provider_revoke', status: 'warn', remediation: 'provider_console_required' },
    ],
    versions: row
      ? {
          binding: row.bindingVersion,
          claim: row.claimVersion,
          current_claim: row.currentClaimVersion,
        }
      : null,
  };
}

export type StripeWebhookReservation =
  | { action: 'process'; id: number }
  | { action: 'duplicate'; status: string | null };

export async function revalidateStripeRuntimeRoute(
  tx: Tx,
  route: StripeRuntimeRoute,
  options?: { lockProductIdentity?: boolean },
): Promise<boolean> {
  // Always keep site -> ownership/bindings lock order across Stripe V2 runtime
  // paths, while limiting the signup advisory lock strictly to customer
  // identity paths so slow invoice/charge fetches cannot block user signups.
  if (options?.lockProductIdentity) {
    await acquireProductIdentityLock(tx, route.siteId, route.orgId);
  } else if (typeof (tx as { execute?: unknown }).execute === 'function') {
    await tx.execute(
      sql`SELECT id FROM sites WHERE id = ${route.siteId} AND org_id = ${route.orgId} FOR KEY SHARE`,
    );
  }
  if (route.source === 'legacy_observed') {
    const [row] = await tx
      .select({
        ownershipStatus: stripeAccountOwnership.status,
        currentClaimVersion: stripeAccountOwnership.currentClaimVersion,
        generationStatus: stripeAccountClaimGenerations.status,
        generationSiteId: stripeAccountClaimGenerations.activeSiteId,
        mappingStatus: stripeAccountMappings.status,
      })
      .from(stripeAccountOwnership)
      .innerJoin(
        stripeAccountClaimGenerations,
        and(
          eq(stripeAccountClaimGenerations.ownershipId, route.ownershipId),
          eq(stripeAccountClaimGenerations.claimVersion, route.claimVersion),
          eq(stripeAccountClaimGenerations.orgId, route.orgId),
        ),
      )
      .innerJoin(
        stripeAccountMappings,
        and(
          eq(stripeAccountMappings.ownershipId, route.ownershipId),
          eq(stripeAccountMappings.claimVersion, route.claimVersion),
          eq(stripeAccountMappings.orgId, route.orgId),
          eq(stripeAccountMappings.siteId, route.siteId),
          eq(stripeAccountMappings.sourceKind, 'legacy'),
          eq(stripeAccountMappings.sourceUid, `legacy-site-${route.siteId}`),
        ),
      )
      .where(eq(stripeAccountOwnership.id, route.ownershipId))
      .for('update')
      .limit(1);
    return Boolean(
      row &&
      row.ownershipStatus === 'claimed' &&
      row.currentClaimVersion === route.claimVersion &&
      row.generationStatus === 'active' &&
      row.generationSiteId === route.siteId &&
      row.mappingStatus === 'active',
    );
  }
  const [row] = await tx
    .select({
      ownershipStatus: stripeAccountOwnership.status,
      currentClaimVersion: stripeAccountOwnership.currentClaimVersion,
      generationStatus: stripeAccountClaimGenerations.status,
      bindingStatus: stripeSiteBindings.status,
      mappingStatus: stripeAccountMappings.status,
    })
    .from(stripeAccountOwnership)
    .innerJoin(
      stripeAccountClaimGenerations,
      and(
        eq(stripeAccountClaimGenerations.ownershipId, stripeAccountOwnership.id),
        eq(stripeAccountClaimGenerations.claimVersion, route.claimVersion),
        eq(stripeAccountClaimGenerations.orgId, route.orgId),
        eq(stripeAccountClaimGenerations.activeSiteId, route.siteId),
        eq(stripeAccountClaimGenerations.status, 'active'),
      ),
    )
    .innerJoin(
      stripeSiteBindings,
      and(
        eq(stripeSiteBindings.ownershipId, route.ownershipId),
        eq(stripeSiteBindings.claimVersion, route.claimVersion),
        eq(stripeSiteBindings.id, route.bindingId),
        eq(stripeSiteBindings.siteId, route.siteId),
        eq(stripeSiteBindings.orgId, route.orgId),
        eq(stripeSiteBindings.bindingVersion, route.bindingVersion),
      ),
    )
    .innerJoin(
      stripeAccountMappings,
      and(
        eq(stripeAccountMappings.ownershipId, route.ownershipId),
        eq(stripeAccountMappings.claimVersion, route.claimVersion),
        eq(stripeAccountMappings.orgId, route.orgId),
        eq(stripeAccountMappings.siteId, route.siteId),
        eq(stripeAccountMappings.sourceKind, 'managed'),
        eq(stripeAccountMappings.sourceUid, route.connectionUid),
      ),
    )
    .where(eq(stripeAccountOwnership.id, route.ownershipId))
    .for('update')
    .limit(1);
  return Boolean(
    row &&
    row.ownershipStatus === 'claimed' &&
    row.currentClaimVersion === route.claimVersion &&
    row.generationStatus === 'active' &&
    row.bindingStatus === 'active' &&
    row.mappingStatus === 'active',
  );
}

export async function reserveStripeWebhookEventV2(
  tx: Tx,
  input: { ownershipId: number; stripeEventId: string; eventType: string; payloadJson: unknown },
  now = new Date(),
): Promise<StripeWebhookReservation> {
  const [inserted] = await tx
    .insert(stripeWebhookEventReservations)
    .values({
      ownershipId: input.ownershipId,
      stripeEventId: input.stripeEventId,
      eventType: input.eventType,
      status: 'processing',
      payloadJson: input.payloadJson,
      receivedAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: stripeWebhookEventReservations.id });
  if (inserted) return { action: 'process', id: inserted.id };
  const [existing] = await tx
    .select({ status: stripeWebhookEventReservations.status })
    .from(stripeWebhookEventReservations)
    .where(
      and(
        eq(stripeWebhookEventReservations.ownershipId, input.ownershipId),
        eq(stripeWebhookEventReservations.stripeEventId, input.stripeEventId),
      ),
    )
    .limit(1);
  return { action: 'duplicate', status: existing?.status ?? null };
}

export async function finalizeStripeWebhookEventV2(
  tx: Tx,
  input: { ownershipId: number; stripeEventId: string; status: string; error: string | null },
): Promise<void> {
  await tx
    .update(stripeWebhookEventReservations)
    .set({
      status: input.status,
      error: input.error,
      processedAt: new Date(),
    })
    .where(
      and(
        eq(stripeWebhookEventReservations.ownershipId, input.ownershipId),
        eq(stripeWebhookEventReservations.stripeEventId, input.stripeEventId),
      ),
    );
}

/**
 * Read-only provider identity probe used by the explicit legacy preflight.
 * It returns only a stable fingerprint and never a raw account id.
 */
export async function fingerprintStripeApiToken(apiToken: string): Promise<string> {
  return stripeAccountFingerprint(await stripeAccountIdFromToken(apiToken));
}

/** Confirmation material is short-lived operator input, not a credential. It
 * is still HMACed before persistence so a database reader cannot replay an
 * intent by recovering the raw token. The role and candidate id are bound into
 * the digest to prevent a target confirmation being reused as a source or
 * candidate confirmation. */
export function hashStripeClaimConfirmation(
  intentUid: string,
  rawToken: string,
  role: 'source' | 'target' | 'candidate' | 'platform',
  candidateId?: number | null,
): string {
  if (!boundedSecret(rawToken)) throw fixedError('stripe_account_unavailable');
  return crypto
    .createHmac('sha256', fingerprintKey())
    .update(`stripe-claim:${intentUid}:${role}:${candidateId ?? ''}:${rawToken}`)
    .digest('hex');
}

function sameSecretDigest(expected: string, actual: string): boolean {
  const left = Buffer.from(expected, 'hex');
  const right = Buffer.from(actual, 'hex');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export type StripeClaimIntentCandidateConfirmation = {
  orgId: string;
  candidateId: number;
  token: string;
};

export function requiredStripeClaimConfirmationRoles(
  mode: 'transfer' | 'resolve_conflict',
  candidateCount: number,
): Array<'source' | 'target' | 'candidate' | 'platform'> {
  const roles: Array<'source' | 'target' | 'candidate' | 'platform'> = ['target', 'platform'];
  if (mode === 'transfer') roles.unshift('source');
  for (let i = 0; i < candidateCount; i++) roles.push('candidate');
  return roles;
}

const CLAIM_INTENT_MAX_LIFETIME_MS = 30 * 60 * 1000;

export function stripeClaimCandidateSetDigest(
  candidates: Array<{ id: number; orgId: string; observedClaimVersion: number }>,
): string {
  const canonical = [...candidates]
    .sort((a, b) => a.id - b.id)
    .map((candidate) => [candidate.id, candidate.orgId, candidate.observedClaimVersion]);
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** Disable a managed source binding without tombstoning the global ownership.
 * This is the source-organization step before a two-party transfer intent is
 * created. The generation remains an immutable provenance record, but no
 * active binding/mapping can route traffic while the platform waits for the
 * target and platform confirmations. */
export async function prepareStripeClaimTransfer(input: {
  ownershipId: number;
  sourceOrgId: string;
  actor: StripeClaimActor;
}): Promise<{ claimVersion: number; prepared: boolean }> {
  return systemDb.transaction(async (tx) => {
    await assertStripeClaimActor(tx, input.actor, input.sourceOrgId, false);
    const candidateBindingSites = await tx
      .select({ siteId: stripeSiteBindings.siteId })
      .from(stripeSiteBindings)
      .where(
        and(
          eq(stripeSiteBindings.ownershipId, input.ownershipId),
          eq(stripeSiteBindings.orgId, input.sourceOrgId),
          eq(stripeSiteBindings.status, 'active'),
        ),
      );
    const candidateSiteIds = [...new Set(candidateBindingSites.map((row) => row.siteId))].sort(
      (a, b) => a - b,
    );
    const lockedSites =
      candidateSiteIds.length === 0
        ? []
        : await tx
            .select({ id: sites.id })
            .from(sites)
            .where(and(inArray(sites.id, candidateSiteIds), eq(sites.orgId, input.sourceOrgId)))
            .orderBy(sites.id)
            .for('update');
    const lockedSiteIds = new Set(lockedSites.map((s) => s.id));
    const [ownershipRef] = await tx
      .select({
        id: stripeAccountOwnership.id,
        providerAccountFingerprint: stripeAccountOwnership.providerAccountFingerprint,
      })
      .from(stripeAccountOwnership)
      .where(eq(stripeAccountOwnership.id, input.ownershipId))
      .limit(1);
    if (!ownershipRef) throw fixedError('stripe_account_unavailable', 409);
    await lockFingerprint(tx, ownershipRef.providerAccountFingerprint);
    const [ownership] = await tx
      .select()
      .from(stripeAccountOwnership)
      .where(eq(stripeAccountOwnership.id, input.ownershipId))
      .for('update')
      .limit(1);
    if (!ownership || ownership.status !== 'claimed')
      throw fixedError('stripe_account_unavailable', 409);
    const generation = await activeGeneration(tx, ownership.id, ownership.currentClaimVersion ?? 0);
    if (!generation || generation.orgId !== input.sourceOrgId)
      throw fixedError('stripe_account_unavailable', 409);
    const bindings = await tx
      .select()
      .from(stripeSiteBindings)
      .where(
        and(
          eq(stripeSiteBindings.ownershipId, ownership.id),
          eq(stripeSiteBindings.status, 'active'),
        ),
      )
      .orderBy(stripeSiteBindings.id)
      .for('update');
    if (bindings.length === 0) return { claimVersion: generation.claimVersion, prepared: false };
    if (
      bindings.some(
        (binding) => binding.orgId !== input.sourceOrgId || !lockedSiteIds.has(binding.siteId),
      )
    ) {
      throw fixedError('stripe_account_unavailable', 409);
    }
    for (const binding of bindings) {
      const [connection] = await tx
        .select({ connectionUid: stripeProviderConnections.connectionUid })
        .from(stripeProviderConnections)
        .where(
          and(
            eq(stripeProviderConnections.id, binding.connectionId),
            eq(stripeProviderConnections.orgId, input.sourceOrgId),
          ),
        )
        .limit(1);
      if (!connection) throw fixedError('stripe_account_unavailable', 409);
      await tx
        .insert(stripeAccountClaimCandidates)
        .values({
          ownershipId: ownership.id,
          orgId: input.sourceOrgId,
          siteId: binding.siteId,
          sourceKind: 'managed',
          sourceUid: connection.connectionUid,
          observedClaimVersion: generation.claimVersion,
          status: 'selected',
          resolvedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [
            stripeAccountClaimCandidates.ownershipId,
            stripeAccountClaimCandidates.orgId,
            stripeAccountClaimCandidates.siteId,
            stripeAccountClaimCandidates.sourceKind,
            stripeAccountClaimCandidates.sourceUid,
          ],
          set: {
            observedClaimVersion: generation.claimVersion,
            status: 'selected',
            resolvedAt: new Date(),
          },
        });
      await tx
        .update(stripeSiteBindings)
        .set({
          status: 'disabled',
          bindingVersion: sql`${stripeSiteBindings.bindingVersion} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(stripeSiteBindings.id, binding.id));
      await tx
        .update(stripeAccountMappings)
        .set({ status: 'retired', retiredAt: new Date() })
        .where(
          and(
            eq(stripeAccountMappings.ownershipId, ownership.id),
            eq(stripeAccountMappings.siteId, binding.siteId),
            eq(stripeAccountMappings.status, 'active'),
          ),
        );
      await tx
        .update(stripeProviderConnections)
        .set({
          status: 'disconnected',
          authorizationVersion: sql`${stripeProviderConnections.authorizationVersion} + 1`,
          disconnectedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(stripeProviderConnections.id, binding.connectionId));
      await insertTransactionalCredentialAudit(tx, {
        auditScope: 'tenant',
        orgId: input.sourceOrgId,
        actor: input.actor,
        action: 'stripe.transfer_prepared',
        targetType: 'stripe_site_binding',
        targetId: binding.bindingUid,
        siteId: binding.siteId,
      });
    }
    return { claimVersion: generation.claimVersion, prepared: true };
  });
}

/** Create a durable, expiring transfer/conflict intent. The caller must be a
 * platform integration administrator; this function deliberately has no
 * public API route. It records the expected claim version and the hash of each
 * party's one-time confirmation in one transaction. */
export async function createStripeClaimIntent(input: {
  ownershipId: number;
  mode: 'transfer' | 'resolve_conflict';
  expectedClaimVersion: number;
  sourceOrgId?: string | null;
  targetOrgId: string;
  targetSiteId: number;
  targetCandidateId?: number | null;
  candidateSetDigest: string;
  expiresAt: Date;
  sourceToken?: string;
  targetToken: string;
  platformToken: string;
  candidateConfirmations?: StripeClaimIntentCandidateConfirmation[];
  actor: StripeClaimActor;
}): Promise<{ intentUid: string; expiresAt: Date }> {
  const now = Date.now();
  if (
    input.expiresAt.getTime() <= now ||
    input.expiresAt.getTime() - now > CLAIM_INTENT_MAX_LIFETIME_MS
  )
    throw fixedError('stripe_account_unavailable');
  if (input.mode === 'transfer' && !input.sourceOrgId)
    throw fixedError('stripe_account_unavailable');
  if (input.mode === 'transfer' && !input.sourceToken)
    throw fixedError('stripe_account_unavailable');
  if (
    input.mode === 'resolve_conflict' &&
    (!input.candidateConfirmations || input.candidateConfirmations.length === 0)
  ) {
    throw fixedError('stripe_account_unavailable');
  }
  if (!input.candidateSetDigest || input.candidateSetDigest.length > 256)
    throw fixedError('stripe_account_unavailable');

  const intentUid = `stripe_intent_${crypto.randomUUID().replaceAll('-', '')}`;
  const sourceHash = input.sourceToken
    ? hashStripeClaimConfirmation(intentUid, input.sourceToken, 'source')
    : null;
  const targetHash = hashStripeClaimConfirmation(intentUid, input.targetToken, 'target');
  const platformHash = hashStripeClaimConfirmation(intentUid, input.platformToken, 'platform');

  return systemDb.transaction(async (tx) => {
    await assertStripeClaimActor(tx, input.actor, input.targetOrgId, true);
    const [site] = await tx
      .select({ id: sites.id, orgId: sites.orgId })
      .from(sites)
      .where(
        and(
          eq(sites.id, input.targetSiteId),
          eq(sites.orgId, input.targetOrgId),
          isNull(sites.archivedAt),
        ),
      )
      .for('update')
      .limit(1);
    if (!site) throw fixedError('site_binding_invalid', 404);
    const [ownershipRef] = await tx
      .select({
        id: stripeAccountOwnership.id,
        providerAccountFingerprint: stripeAccountOwnership.providerAccountFingerprint,
      })
      .from(stripeAccountOwnership)
      .where(eq(stripeAccountOwnership.id, input.ownershipId))
      .limit(1);
    if (!ownershipRef) throw fixedError('stripe_account_unavailable', 409);
    await lockFingerprint(tx, ownershipRef.providerAccountFingerprint);
    const [ownership] = await tx
      .select()
      .from(stripeAccountOwnership)
      .where(eq(stripeAccountOwnership.id, input.ownershipId))
      .for('update')
      .limit(1);
    if (!ownership || ownership.claimVersion !== input.expectedClaimVersion)
      throw fixedError('stripe_account_unavailable', 409);
    if (input.mode === 'transfer' && ownership.status !== 'claimed')
      throw fixedError('stripe_account_unavailable', 409);
    if (input.mode === 'resolve_conflict' && ownership.status !== 'conflict')
      throw fixedError('stripe_account_unavailable', 409);
    const liveCandidates = await tx
      .select({
        id: stripeAccountClaimCandidates.id,
        orgId: stripeAccountClaimCandidates.orgId,
        observedClaimVersion: stripeAccountClaimCandidates.observedClaimVersion,
        status: stripeAccountClaimCandidates.status,
      })
      .from(stripeAccountClaimCandidates)
      .where(
        and(
          eq(stripeAccountClaimCandidates.ownershipId, input.ownershipId),
          inArray(stripeAccountClaimCandidates.status, ['pending', 'selected']),
        ),
      );
    const computedCandidateSetDigest = stripeClaimCandidateSetDigest(liveCandidates);
    if (input.candidateSetDigest !== computedCandidateSetDigest)
      throw fixedError('stripe_account_unavailable', 409);
    if (input.mode === 'transfer') {
      if (input.targetCandidateId == null) throw fixedError('stripe_account_unavailable', 409);
      const generation = await activeGeneration(
        tx,
        ownership.id,
        ownership.currentClaimVersion ?? 0,
      );
      if (!generation || generation.orgId !== input.sourceOrgId)
        throw fixedError('stripe_account_unavailable', 409);
      const [activeBinding] = await tx
        .select({ id: stripeSiteBindings.id })
        .from(stripeSiteBindings)
        .where(
          and(
            eq(stripeSiteBindings.ownershipId, input.ownershipId),
            eq(stripeSiteBindings.status, 'active'),
          ),
        )
        .limit(1);
      if (activeBinding) throw fixedError('stripe_account_unavailable', 409);
      const sourceCandidate = await tx
        .select({ orgId: stripeAccountClaimCandidates.orgId })
        .from(stripeAccountClaimCandidates)
        .where(
          and(
            eq(stripeAccountClaimCandidates.ownershipId, input.ownershipId),
            eq(stripeAccountClaimCandidates.orgId, input.sourceOrgId!),
            inArray(stripeAccountClaimCandidates.status, ['pending', 'selected']),
          ),
        )
        .limit(1);
      if (sourceCandidate.length === 0) throw fixedError('stripe_account_unavailable', 409);
    }

    if (input.targetCandidateId != null) {
      const [candidate] = await tx
        .select()
        .from(stripeAccountClaimCandidates)
        .where(
          and(
            eq(stripeAccountClaimCandidates.id, input.targetCandidateId),
            eq(stripeAccountClaimCandidates.ownershipId, input.ownershipId),
            eq(stripeAccountClaimCandidates.orgId, input.targetOrgId),
            eq(stripeAccountClaimCandidates.siteId, input.targetSiteId),
            inArray(stripeAccountClaimCandidates.status, ['pending', 'selected']),
          ),
        )
        .limit(1);
      if (!candidate) throw fixedError('stripe_account_unavailable', 409);
    }
    if (input.mode === 'resolve_conflict') {
      const requestedIds = [
        ...new Set((input.candidateConfirmations ?? []).map((candidate) => candidate.candidateId)),
      ].sort((a, b) => a - b);
      const liveIds = liveCandidates.map((candidate) => candidate.id).sort((a, b) => a - b);
      if (
        requestedIds.length !== liveIds.length ||
        requestedIds.some((id, index) => id !== liveIds[index])
      ) {
        throw fixedError('stripe_account_unavailable', 409);
      }
    }

    const [intent] = await tx
      .insert(stripeAccountClaimIntents)
      .values({
        intentUid,
        ownershipId: input.ownershipId,
        mode: input.mode,
        expectedClaimVersion: input.expectedClaimVersion,
        sourceOrgId: input.sourceOrgId ?? null,
        targetOrgId: input.targetOrgId,
        targetSiteId: input.targetSiteId,
        targetCandidateId: input.targetCandidateId ?? null,
        candidateSetDigest: computedCandidateSetDigest,
        sourceConfirmationHash: sourceHash,
        targetConfirmationHash: targetHash,
        platformConfirmationHash: platformHash,
        status: 'pending',
        expiresAt: input.expiresAt,
      })
      .returning({
        intentUid: stripeAccountClaimIntents.intentUid,
        expiresAt: stripeAccountClaimIntents.expiresAt,
      });
    if (!intent) throw fixedError('stripe_account_unavailable', 500);

    const confirmations: Array<typeof stripeAccountClaimConfirmations.$inferInsert> = [
      {
        intentId: (
          await tx
            .select({ id: stripeAccountClaimIntents.id })
            .from(stripeAccountClaimIntents)
            .where(eq(stripeAccountClaimIntents.intentUid, intentUid))
            .limit(1)
        )[0].id,
        orgId: input.targetOrgId,
        candidateId: null,
        role: 'target',
        confirmationHash: targetHash,
      },
      {
        intentId: (
          await tx
            .select({ id: stripeAccountClaimIntents.id })
            .from(stripeAccountClaimIntents)
            .where(eq(stripeAccountClaimIntents.intentUid, intentUid))
            .limit(1)
        )[0].id,
        orgId: input.targetOrgId,
        candidateId: null,
        role: 'platform',
        confirmationHash: platformHash,
      },
    ];
    if (input.sourceOrgId && sourceHash)
      confirmations.push({
        intentId: (
          await tx
            .select({ id: stripeAccountClaimIntents.id })
            .from(stripeAccountClaimIntents)
            .where(eq(stripeAccountClaimIntents.intentUid, intentUid))
            .limit(1)
        )[0].id,
        orgId: input.sourceOrgId,
        candidateId: null,
        role: 'source',
        confirmationHash: sourceHash,
      });
    for (const candidate of input.candidateConfirmations ?? []) {
      const [candidateRow] = await tx
        .select({ id: stripeAccountClaimCandidates.id })
        .from(stripeAccountClaimCandidates)
        .where(
          and(
            eq(stripeAccountClaimCandidates.id, candidate.candidateId),
            eq(stripeAccountClaimCandidates.ownershipId, input.ownershipId),
            eq(stripeAccountClaimCandidates.orgId, candidate.orgId),
          ),
        )
        .limit(1);
      if (!candidateRow) throw fixedError('stripe_account_unavailable', 409);
      confirmations.push({
        intentId: (
          await tx
            .select({ id: stripeAccountClaimIntents.id })
            .from(stripeAccountClaimIntents)
            .where(eq(stripeAccountClaimIntents.intentUid, intentUid))
            .limit(1)
        )[0].id,
        orgId: candidate.orgId,
        candidateId: candidate.candidateId,
        role: 'candidate',
        confirmationHash: hashStripeClaimConfirmation(
          intentUid,
          candidate.token,
          'candidate',
          candidate.candidateId,
        ),
      });
    }
    await tx.insert(stripeAccountClaimConfirmations).values(confirmations);
    await insertTransactionalCredentialAudit(tx, {
      auditScope: 'tenant',
      orgId: input.targetOrgId,
      actor: input.actor,
      action: 'stripe.claim_intent_created',
      targetType: 'stripe_account_claim_intent',
      targetId: intentUid,
      siteId: input.targetSiteId,
    });
    await insertTransactionalCredentialAudit(tx, {
      auditScope: 'platform',
      actor: input.actor,
      action: 'stripe.claim_intent_created',
      targetType: 'stripe_account_claim_intent',
      targetId: intentUid,
    });
    return intent;
  });
}

/** Record one party's confirmation. The row is single-use and is locked so
 * concurrent confirmations cannot both advance the state machine. */
export async function confirmStripeClaimIntent(input: {
  intentUid: string;
  orgId: string;
  role: 'source' | 'target' | 'candidate' | 'platform';
  rawToken: string;
  candidateId?: number | null;
  actor: StripeClaimActor;
}): Promise<void> {
  return systemDb.transaction(async (tx) => {
    const [intent] = await tx
      .select()
      .from(stripeAccountClaimIntents)
      .where(eq(stripeAccountClaimIntents.intentUid, input.intentUid))
      .for('update')
      .limit(1);
    if (!intent || intent.status !== 'pending' || intent.expiresAt.getTime() <= Date.now())
      throw fixedError('stripe_account_unavailable', 409);
    await assertStripeClaimActor(
      tx,
      input.actor,
      input.role === 'platform' ? null : input.orgId,
      input.role === 'platform',
    );
    const expected = hashStripeClaimConfirmation(
      input.intentUid,
      input.rawToken,
      input.role,
      input.candidateId,
    );
    const [confirmation] = await tx
      .select()
      .from(stripeAccountClaimConfirmations)
      .where(
        and(
          eq(stripeAccountClaimConfirmations.intentId, intent.id),
          eq(stripeAccountClaimConfirmations.orgId, input.orgId),
          eq(stripeAccountClaimConfirmations.role, input.role),
          input.candidateId == null
            ? isNull(stripeAccountClaimConfirmations.candidateId)
            : eq(stripeAccountClaimConfirmations.candidateId, input.candidateId),
        ),
      )
      .for('update')
      .limit(1);
    if (
      !confirmation ||
      confirmation.confirmedAt ||
      confirmation.consumedAt ||
      !sameSecretDigest(confirmation.confirmationHash, expected)
    ) {
      throw fixedError('stripe_account_unavailable', 409);
    }
    await tx
      .update(stripeAccountClaimConfirmations)
      .set({ confirmedAt: new Date() })
      .where(eq(stripeAccountClaimConfirmations.id, confirmation.id));
    if (input.role === 'platform') {
      await insertTransactionalCredentialAudit(tx, {
        auditScope: 'platform',
        actor: input.actor,
        action: 'stripe.claim_intent_confirmed',
        targetType: 'stripe_account_claim_intent',
        targetId: input.intentUid,
      });
    } else {
      await insertTransactionalCredentialAudit(tx, {
        auditScope: 'tenant',
        orgId: input.orgId,
        actor: input.actor,
        action: 'stripe.claim_intent_confirmed',
        targetType: 'stripe_account_claim_intent',
        targetId: input.intentUid,
      });
    }
  });
}

/** Execute only after every required confirmation is present and the claim
 * version still matches. This is the CAS fence for transfer/conflict repair;
 * old generations and mappings are retained as tombstones and never deleted. */
export async function executeStripeClaimIntent(input: {
  intentUid: string;
  candidateSetDigest: string;
  targetConnectionUid?: string;
  targetWebhookSecret?: string;
  actor: StripeClaimActor;
}): Promise<{ claimVersion: number; targetSiteId: number }> {
  return systemDb.transaction(async (tx) => {
    await assertStripeClaimActor(tx, input.actor, null, true);
    const [intent] = await tx
      .select()
      .from(stripeAccountClaimIntents)
      .where(eq(stripeAccountClaimIntents.intentUid, input.intentUid))
      .for('update')
      .limit(1);
    if (
      !intent ||
      intent.status !== 'pending' ||
      intent.expiresAt.getTime() <= Date.now() ||
      intent.candidateSetDigest !== input.candidateSetDigest
    ) {
      throw fixedError('stripe_account_unavailable', 409);
    }
    const [site] = await tx
      .select({ id: sites.id, orgId: sites.orgId })
      .from(sites)
      .where(
        and(
          eq(sites.id, intent.targetSiteId),
          eq(sites.orgId, intent.targetOrgId),
          isNull(sites.archivedAt),
        ),
      )
      .for('update')
      .limit(1);
    if (!site) throw fixedError('site_binding_invalid', 404);
    const [ownershipRef] = await tx
      .select({
        id: stripeAccountOwnership.id,
        providerAccountFingerprint: stripeAccountOwnership.providerAccountFingerprint,
      })
      .from(stripeAccountOwnership)
      .where(eq(stripeAccountOwnership.id, intent.ownershipId))
      .limit(1);
    if (!ownershipRef) throw fixedError('stripe_account_unavailable', 409);
    await lockFingerprint(tx, ownershipRef.providerAccountFingerprint);
    const [ownership] = await tx
      .select()
      .from(stripeAccountOwnership)
      .where(eq(stripeAccountOwnership.id, intent.ownershipId))
      .for('update')
      .limit(1);
    if (!ownership || ownership.claimVersion !== intent.expectedClaimVersion)
      throw fixedError('stripe_account_unavailable', 409);
    if (
      (intent.mode === 'transfer' && ownership.status !== 'claimed') ||
      (intent.mode === 'resolve_conflict' && ownership.status !== 'conflict')
    )
      throw fixedError('stripe_account_unavailable', 409);

    // The source preparation step is a freeze fence, not a best-effort hint.
    // A stale intent must never silently retire a newly recreated binding. Lock
    // and recheck every active binding after taking the ownership lock; any
    // active row means a source or another operator changed state meanwhile.
    const activeBindings = await tx
      .select({ id: stripeSiteBindings.id })
      .from(stripeSiteBindings)
      .where(
        and(
          eq(stripeSiteBindings.ownershipId, intent.ownershipId),
          eq(stripeSiteBindings.status, 'active'),
        ),
      )
      .for('update');
    if (activeBindings.length > 0) throw fixedError('stripe_account_unavailable', 409);

    const liveCandidates = await tx
      .select({
        id: stripeAccountClaimCandidates.id,
        orgId: stripeAccountClaimCandidates.orgId,
        observedClaimVersion: stripeAccountClaimCandidates.observedClaimVersion,
      })
      .from(stripeAccountClaimCandidates)
      .where(
        and(
          eq(stripeAccountClaimCandidates.ownershipId, intent.ownershipId),
          inArray(stripeAccountClaimCandidates.status, ['pending', 'selected']),
        ),
      );
    const computedCandidateSetDigest = stripeClaimCandidateSetDigest(liveCandidates);
    if (
      computedCandidateSetDigest !== intent.candidateSetDigest ||
      computedCandidateSetDigest !== input.candidateSetDigest
    ) {
      throw fixedError('stripe_account_unavailable', 409);
    }

    const confirmations = await tx
      .select()
      .from(stripeAccountClaimConfirmations)
      .where(eq(stripeAccountClaimConfirmations.intentId, intent.id));
    const candidateCount = confirmations.filter((row) => row.role === 'candidate').length;
    const requiredRoles = requiredStripeClaimConfirmationRoles(
      intent.mode as 'transfer' | 'resolve_conflict',
      candidateCount,
    );
    const required = confirmations.filter((row) =>
      requiredRoles.includes(row.role as (typeof requiredRoles)[number]),
    );
    if (
      required.length !== requiredRoles.length ||
      required.some((row) => !row.confirmedAt || row.consumedAt)
    )
      throw fixedError('stripe_account_unavailable', 409);

    const targetCandidate =
      intent.targetCandidateId == null
        ? null
        : ((
            await tx
              .select()
              .from(stripeAccountClaimCandidates)
              .where(
                and(
                  eq(stripeAccountClaimCandidates.id, intent.targetCandidateId),
                  eq(stripeAccountClaimCandidates.ownershipId, intent.ownershipId),
                  eq(stripeAccountClaimCandidates.orgId, intent.targetOrgId),
                  eq(stripeAccountClaimCandidates.siteId, intent.targetSiteId),
                  inArray(stripeAccountClaimCandidates.status, ['pending', 'selected']),
                ),
              )
              .for('update')
              .limit(1)
          )[0] ?? null);
    if ((intent.mode === 'resolve_conflict' || intent.mode === 'transfer') && !targetCandidate)
      throw fixedError('stripe_account_unavailable', 409);

    const targetSourceKind = targetCandidate?.sourceKind ?? 'managed';
    const targetConnectionUid =
      targetCandidate?.sourceKind === 'managed'
        ? targetCandidate.sourceUid
        : input.targetConnectionUid;
    let targetConnection: StripeConnectionRow | null = null;
    if (targetSourceKind === 'managed') {
      if (!targetConnectionUid || !boundedSecret(input.targetWebhookSecret))
        throw fixedError('stripe_account_unavailable', 409);
      const [connection] = await tx
        .select()
        .from(stripeProviderConnections)
        .where(
          and(
            eq(stripeProviderConnections.orgId, intent.targetOrgId),
            eq(stripeProviderConnections.connectionUid, targetConnectionUid),
            eq(stripeProviderConnections.status, 'active'),
            eq(
              stripeProviderConnections.providerAccountFingerprint,
              ownership.providerAccountFingerprint,
            ),
          ),
        )
        .for('update')
        .limit(1);
      if (!connection) throw fixedError('stripe_account_unavailable', 409);
      const [existingTargetBinding] = await tx
        .select({ id: stripeSiteBindings.id })
        .from(stripeSiteBindings)
        .where(
          and(
            eq(stripeSiteBindings.siteId, intent.targetSiteId),
            eq(stripeSiteBindings.status, 'active'),
          ),
        )
        .limit(1);
      if (existingTargetBinding) throw fixedError('stripe_account_unavailable', 409);
      targetConnection = connection;
    }

    await tx
      .update(stripeAccountMappings)
      .set({ status: 'retired', retiredAt: new Date() })
      .where(
        and(
          eq(stripeAccountMappings.ownershipId, intent.ownershipId),
          eq(stripeAccountMappings.status, 'active'),
        ),
      );
    // The active-binding assertion above is intentionally repeated as a
    // predicate on this defensive update. It should affect zero rows in the
    // normal path; keeping the predicate prevents a future refactor from
    // turning a stale intent into an implicit source takeover.
    await tx
      .update(stripeSiteBindings)
      .set({
        status: 'disabled',
        bindingVersion: sql`${stripeSiteBindings.bindingVersion} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(stripeSiteBindings.ownershipId, intent.ownershipId),
          eq(stripeSiteBindings.status, 'active'),
        ),
      );
    await tx
      .update(stripeSubscriptions)
      .set({ status: 'detached', updatedAt: sql`now()` })
      .where(
        and(
          eq(stripeSubscriptions.ownershipId, intent.ownershipId),
          ne(stripeSubscriptions.siteId, intent.targetSiteId),
          inArray(stripeSubscriptions.status, [
            'active',
            'past_due',
            'trialing',
            'unpaid',
            'incomplete',
            'paused',
          ]),
        ),
      );
    await tx
      .update(stripeAccountClaimGenerations)
      .set({ status: 'retired', retiredAt: new Date() })
      .where(
        and(
          eq(stripeAccountClaimGenerations.ownershipId, intent.ownershipId),
          eq(stripeAccountClaimGenerations.status, 'active'),
        ),
      );
    const claimVersion = ownership.claimVersion + 1;
    const [generation] = await tx
      .insert(stripeAccountClaimGenerations)
      .values({
        ownershipId: intent.ownershipId,
        claimVersion,
        orgId: intent.targetOrgId,
        activeSiteId: intent.targetSiteId,
        status: 'active',
      })
      .returning();
    if (!generation) throw fixedError('stripe_account_unavailable', 500);
    await tx
      .update(stripeAccountOwnership)
      .set({
        status: 'claimed',
        currentClaimVersion: claimVersion,
        claimVersion,
        updatedAt: new Date(),
      })
      .where(eq(stripeAccountOwnership.id, intent.ownershipId));
    const sourceKind = targetSourceKind;
    const sourceUid =
      targetSourceKind === 'legacy' ? targetCandidate!.sourceUid : targetConnectionUid!;
    if (targetConnection) {
      const bindingUid = `stripe_binding_${crypto.randomUUID().replaceAll('-', '')}`;
      await tx.insert(stripeSiteBindings).values({
        bindingUid,
        orgId: intent.targetOrgId,
        siteId: intent.targetSiteId,
        connectionId: targetConnection.id,
        ownershipId: intent.ownershipId,
        claimVersion,
        encryptedWebhookSecret: encryptRequired(input.targetWebhookSecret!),
        ciphertextKeyId: currentCiphertextKeyId(),
        status: 'active',
        createdByUserId: input.actor.baUserId,
      });
    }
    await tx.insert(stripeAccountMappings).values({
      orgId: intent.targetOrgId,
      siteId: intent.targetSiteId,
      ownershipId: intent.ownershipId,
      claimVersion,
      sourceKind,
      sourceUid,
      status: 'active',
    });
    await tx
      .update(stripeAccountClaimCandidates)
      .set({ status: 'loser', resolvedAt: new Date() })
      .where(
        and(
          eq(stripeAccountClaimCandidates.ownershipId, intent.ownershipId),
          sql`${stripeAccountClaimCandidates.id} <> ${intent.targetCandidateId ?? -1}`,
        ),
      );
    if (targetCandidate)
      await tx
        .update(stripeAccountClaimCandidates)
        .set({ status: 'selected', observedClaimVersion: claimVersion, resolvedAt: new Date() })
        .where(eq(stripeAccountClaimCandidates.id, targetCandidate.id));
    await tx
      .update(stripeAccountClaimConfirmations)
      .set({ consumedAt: new Date() })
      .where(eq(stripeAccountClaimConfirmations.intentId, intent.id));
    await tx
      .update(stripeAccountClaimIntents)
      .set({ status: 'consumed', consumedAt: new Date() })
      .where(eq(stripeAccountClaimIntents.id, intent.id));
    for (const orgId of [...new Set(confirmations.map((confirmation) => confirmation.orgId))]) {
      await insertTransactionalCredentialAudit(tx, {
        auditScope: 'tenant',
        orgId,
        actor: input.actor,
        action: 'stripe.claim_intent_executed',
        targetType: 'stripe_account_claim_intent',
        targetId: intent.intentUid,
        siteId: orgId === intent.targetOrgId ? intent.targetSiteId : null,
      });
    }
    await insertTransactionalCredentialAudit(tx, {
      auditScope: 'platform',
      actor: input.actor,
      action: 'stripe.claim_intent_executed',
      targetType: 'stripe_account_claim_intent',
      targetId: intent.intentUid,
    });
    return { claimVersion, targetSiteId: intent.targetSiteId };
  });
}

type LegacyStripeObservationInput = {
  orgId: string;
  siteId: number;
  sourceUid: string;
  providerAccountFingerprint: string;
  actor: StripeClaimActor;
};

async function lockAndValidateLegacyObservationSites(
  tx: Tx,
  inputs: LegacyStripeObservationInput[],
): Promise<void> {
  const uniqueBySite = new Map<number, string>();
  for (const item of inputs) {
    const existingOrg = uniqueBySite.get(item.siteId);
    if (existingOrg && existingOrg !== item.orgId) {
      throw fixedError('site_binding_invalid', 404);
    }
    uniqueBySite.set(item.siteId, item.orgId);
  }
  const sortedSiteIds = [...uniqueBySite.keys()].sort((a, b) => a - b);
  for (const siteId of sortedSiteIds) {
    const orgId = uniqueBySite.get(siteId)!;
    const [site] = await tx
      .select({ id: sites.id })
      .from(sites)
      .where(and(eq(sites.id, siteId), eq(sites.orgId, orgId), isNull(sites.archivedAt)))
      .for('update')
      .limit(1);
    if (!site) throw fixedError('site_binding_invalid', 404);
  }
}

async function recordLegacyStripeObservationTx(
  tx: Tx,
  input: LegacyStripeObservationInput,
): Promise<'claimed' | 'conflict'> {
  await lockFingerprint(tx, input.providerAccountFingerprint);
  const ownership = await ensureOwnership(tx, input.providerAccountFingerprint);
  if (ownership.status === 'retired') accountUnavailable();

  // Preserve every site as provenance even after the ownership is already a
  // conflict. This makes a full preflight auditable and keeps later sites
  // fail-closed; only the explicit intent executor may reopen the tombstone.
  if (ownership.status === 'conflict') {
    await tx
      .insert(stripeAccountClaimCandidates)
      .values({
        ownershipId: ownership.id,
        orgId: input.orgId,
        siteId: input.siteId,
        sourceKind: 'legacy',
        sourceUid: input.sourceUid,
        observedClaimVersion: ownership.claimVersion,
        status: 'pending',
      })
      .onConflictDoUpdate({
        target: [
          stripeAccountClaimCandidates.ownershipId,
          stripeAccountClaimCandidates.orgId,
          stripeAccountClaimCandidates.siteId,
          stripeAccountClaimCandidates.sourceKind,
          stripeAccountClaimCandidates.sourceUid,
        ],
        set: { observedClaimVersion: ownership.claimVersion, status: 'pending', resolvedAt: null },
      });
    await insertTransactionalCredentialAudit(tx, {
      auditScope: 'tenant',
      orgId: input.orgId,
      actor: input.actor,
      action: 'stripe.legacy_preflight_conflict',
      targetType: 'stripe_account_claim_candidate',
      targetId: input.sourceUid,
      siteId: input.siteId,
    });
    return 'conflict';
  }
  await tx
    .insert(stripeAccountClaimCandidates)
    .values({
      ownershipId: ownership.id,
      orgId: input.orgId,
      siteId: input.siteId,
      sourceKind: 'legacy',
      sourceUid: input.sourceUid,
      observedClaimVersion: ownership.claimVersion,
      status: 'pending',
    })
    .onConflictDoUpdate({
      target: [
        stripeAccountClaimCandidates.ownershipId,
        stripeAccountClaimCandidates.orgId,
        stripeAccountClaimCandidates.siteId,
        stripeAccountClaimCandidates.sourceKind,
        stripeAccountClaimCandidates.sourceUid,
      ],
      set: { observedClaimVersion: ownership.claimVersion, status: 'pending', resolvedAt: null },
    });
  // `selected` remains live provenance. A later scan of the same account
  // must see it when deciding whether the ownership has become ambiguous.
  const candidates = await tx
    .select({
      id: stripeAccountClaimCandidates.id,
      orgId: stripeAccountClaimCandidates.orgId,
      siteId: stripeAccountClaimCandidates.siteId,
    })
    .from(stripeAccountClaimCandidates)
    .where(
      and(
        eq(stripeAccountClaimCandidates.ownershipId, ownership.id),
        inArray(stripeAccountClaimCandidates.status, ['pending', 'selected']),
      ),
    );
  if (candidates.length !== 1) {
    await tx
      .update(stripeAccountMappings)
      .set({ status: 'retired', retiredAt: new Date() })
      .where(
        and(
          eq(stripeAccountMappings.ownershipId, ownership.id),
          eq(stripeAccountMappings.status, 'active'),
        ),
      );
    await tx
      .update(stripeSiteBindings)
      .set({
        status: 'disabled',
        bindingVersion: sql`${stripeSiteBindings.bindingVersion} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(stripeSiteBindings.ownershipId, ownership.id),
          eq(stripeSiteBindings.status, 'active'),
        ),
      );
    await tx
      .update(stripeAccountClaimGenerations)
      .set({ status: 'retired', retiredAt: new Date() })
      .where(
        and(
          eq(stripeAccountClaimGenerations.ownershipId, ownership.id),
          eq(stripeAccountClaimGenerations.status, 'active'),
        ),
      );
    await tx
      .update(stripeAccountOwnership)
      .set({
        status: 'conflict',
        currentClaimVersion: null,
        claimVersion: sql`${stripeAccountOwnership.claimVersion} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(stripeAccountOwnership.id, ownership.id));
    await insertTransactionalCredentialAudit(tx, {
      auditScope: 'tenant',
      orgId: input.orgId,
      actor: input.actor,
      action: 'stripe.legacy_preflight_conflict',
      targetType: 'stripe_account_claim_candidate',
      targetId: input.sourceUid,
      siteId: input.siteId,
    });
    return 'conflict';
  }
  let generation = await activeGeneration(tx, ownership.id, ownership.currentClaimVersion ?? 0);
  if (!generation) {
    const claimVersion = Math.max(1, ownership.claimVersion + 1);
    const [created] = await tx
      .insert(stripeAccountClaimGenerations)
      .values({
        ownershipId: ownership.id,
        claimVersion,
        orgId: input.orgId,
        activeSiteId: input.siteId,
        status: 'active',
      })
      .returning();
    if (!created) accountUnavailable();
    generation = created;
    await tx
      .update(stripeAccountOwnership)
      .set({
        status: 'claimed',
        currentClaimVersion: claimVersion,
        claimVersion,
        updatedAt: new Date(),
      })
      .where(eq(stripeAccountOwnership.id, ownership.id));
  }
  await tx
    .insert(stripeAccountMappings)
    .values({
      orgId: input.orgId,
      siteId: input.siteId,
      ownershipId: ownership.id,
      claimVersion: generation.claimVersion,
      sourceKind: 'legacy',
      sourceUid: input.sourceUid,
      status: 'active',
    })
    .onConflictDoUpdate({
      target: [
        stripeAccountMappings.orgId,
        stripeAccountMappings.sourceKind,
        stripeAccountMappings.sourceUid,
        stripeAccountMappings.claimVersion,
      ],
      set: {
        siteId: input.siteId,
        ownershipId: ownership.id,
        claimVersion: generation.claimVersion,
        status: 'active',
        retiredAt: null,
      },
    });
  await tx
    .update(stripeAccountClaimCandidates)
    .set({ status: 'selected', resolvedAt: new Date() })
    .where(eq(stripeAccountClaimCandidates.id, candidates[0].id));
  await insertTransactionalCredentialAudit(tx, {
    auditScope: 'tenant',
    orgId: input.orgId,
    actor: input.actor,
    action: 'stripe.legacy_preflight_observed',
    targetType: 'stripe_account_claim_candidate',
    targetId: input.sourceUid,
    siteId: input.siteId,
  });
  return 'claimed';
}

/** Record one observation. The batch form below is used by preflight so a
 * partial provider scan cannot leave a half-applied ownership registry. */
export async function recordLegacyStripeObservation(
  input: LegacyStripeObservationInput,
): Promise<'claimed' | 'conflict'> {
  return systemDb.transaction(
    async (tx) => {
      await assertStripeClaimActor(tx, input.actor, input.orgId, false);
      await lockAndValidateLegacyObservationSites(tx, [input]);
      return recordLegacyStripeObservationTx(tx, input);
    },
    { isolationLevel: 'serializable', accessMode: 'read write' },
  );
}

export async function recordLegacyStripeObservations(
  inputs: LegacyStripeObservationInput[],
): Promise<Array<'claimed' | 'conflict'>> {
  return systemDb.transaction(
    async (tx) => {
      // Re-validate the attributable Better Auth actor inside the same write
      // transaction. The CLI's pre-scan is only a UX fast-fail; exported write
      // functions must not trust it, and membership rows are locked so a
      // concurrent revoke cannot race the commit.
      const checked = new Set<string>();
      for (const input of inputs) {
        const key = `${input.actor.baUserId}:${input.orgId}`;
        if (!checked.has(key)) {
          await assertStripeClaimActor(tx, input.actor, input.orgId, false);
          checked.add(key);
        }
      }
      await lockAndValidateLegacyObservationSites(tx, inputs);
      const results: Array<'claimed' | 'conflict'> = [];
      for (const input of inputs) results.push(await recordLegacyStripeObservationTx(tx, input));
      return results;
    },
    { isolationLevel: 'serializable', accessMode: 'read write' },
  );
}

export async function stripeApiKeyForSite(
  siteId: number,
  legacyCiphertext: string | null,
  legacyCiphertextKeyId?: string | null,
): Promise<string | null> {
  if (stripeIntegrationV2Enabled()) {
    const route = await resolveStripeRuntimeRoute(siteId);
    return route?.apiKey ?? null;
  }
  if (!(await stripeLegacySiteRouteAllowed(siteId))) return null;
  return decrypt(legacyCiphertext, legacyCiphertextKeyId);
}

/**
 * Rollback compatibility guard. Before preflight there is no registry row and
 * the legacy path remains available. Once a legacy candidate is recorded, a
 * conflict/retirement permanently fences the old per-site key as well.
 */
export async function stripeLegacySiteRouteAllowed(siteId: number): Promise<boolean> {
  const [mapping] = await systemDb
    .select({
      mappingStatus: stripeAccountMappings.status,
      ownershipStatus: stripeAccountOwnership.status,
      currentClaimVersion: stripeAccountOwnership.currentClaimVersion,
      claimVersion: stripeAccountMappings.claimVersion,
      generationStatus: stripeAccountClaimGenerations.status,
      generationSiteId: stripeAccountClaimGenerations.activeSiteId,
    })
    .from(stripeAccountMappings)
    .innerJoin(
      stripeAccountOwnership,
      eq(stripeAccountOwnership.id, stripeAccountMappings.ownershipId),
    )
    .innerJoin(
      stripeAccountClaimGenerations,
      and(
        eq(stripeAccountClaimGenerations.ownershipId, stripeAccountMappings.ownershipId),
        eq(stripeAccountClaimGenerations.claimVersion, stripeAccountMappings.claimVersion),
      ),
    )
    .where(
      and(
        eq(stripeAccountMappings.siteId, siteId),
        eq(stripeAccountMappings.sourceKind, 'legacy'),
        eq(stripeAccountMappings.sourceUid, `legacy-site-${siteId}`),
        eq(stripeAccountMappings.status, 'active'),
        eq(stripeAccountOwnership.status, 'claimed'),
        eq(stripeAccountOwnership.currentClaimVersion, stripeAccountMappings.claimVersion),
        eq(stripeAccountClaimGenerations.status, 'active'),
        eq(stripeAccountClaimGenerations.activeSiteId, siteId),
      ),
    )
    .orderBy(desc(stripeAccountMappings.claimVersion))
    .limit(1);
  if (!mapping) {
    // A candidate can exist before a first-generation mapping (conflict or a
    // failed/rolled-back preflight). Treat that provenance as an observation,
    // not as permission to fall back to the legacy ciphertext.
    const [candidate] = await systemDb
      .select({ id: stripeAccountClaimCandidates.id })
      .from(stripeAccountClaimCandidates)
      .where(
        and(
          eq(stripeAccountClaimCandidates.siteId, siteId),
          eq(stripeAccountClaimCandidates.sourceKind, 'legacy'),
          eq(stripeAccountClaimCandidates.sourceUid, `legacy-site-${siteId}`),
        ),
      )
      .limit(1);
    return !candidate;
  }
  return (
    mapping.mappingStatus === 'active' &&
    mapping.ownershipStatus === 'claimed' &&
    mapping.currentClaimVersion === mapping.claimVersion &&
    mapping.generationStatus === 'active' &&
    mapping.generationSiteId === siteId
  );
}
