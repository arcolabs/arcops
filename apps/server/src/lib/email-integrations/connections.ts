import crypto from 'node:crypto';
import { and, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';

import {
  emailReceiveAddresses,
  emailProviderConnections,
  emailOAuthCleanups,
  emailSiteChannels,
  type EmailConnectionExternalAccount,
} from '@/db/schema';
import { systemDb } from '@/lib/db/tenant';
import { currentCiphertextKeyId, decrypt, encrypt } from '@/lib/crypto';
import { insertTransactionalCredentialAudit } from '@/lib/transactional-audit';
import type { EmailCredentialBundle, EmailProviderName, OAuthTokenBundle } from './contracts';
import { EmailIntegrationError } from './contracts';
import {
  decryptEmailCredentials,
  decryptEmailWebhookCredentials,
  encryptEmailCredentials,
  encryptEmailWebhookCredentials,
} from './credentials';
import { refreshEmailOAuthToken, revokeEmailOAuthToken } from './oauth-provider';
import { listCloudflareAccounts, listCloudflareZones } from './provider-api';
import { ProviderResponseTooLargeError, readBoundedJson } from './response';
import { emailConnectionMutationLockKey } from './bindings';
import { oauthGrantPurposeForStatus } from '@/lib/integration-control-plane/grant-lifecycle';
import type { IntegrationGrantStatus } from '@/lib/integration-control-plane/contracts';
import { providerReadFetch } from '@/lib/integration-control-plane/provider-readback';
import { emailChannelFingerprint, prepareEmailReauthorization } from './reauthorization';

const PROVIDER_TIMEOUT_MS = 20_000;
const REFRESH_SKEW_MS = 60_000;
const MAX_HEALTH_RESPONSE_BYTES = 2 * 1024 * 1024;
const PREVIOUS_WEBHOOK_SECRET_TTL_MS = 30 * 24 * 60 * 60 * 1_000;

type ConnectionRow = typeof emailProviderConnections.$inferSelect;

function newConnectionUid(): string {
  return `epc_${crypto.randomUUID().replaceAll('-', '')}`;
}

export function deriveEmailProviderAccountKey(
  provider: EmailProviderName,
  externalAccount: EmailConnectionExternalAccount,
  bundle?: Partial<Pick<EmailCredentialBundle, 'accountId' | 'accessToken' | 'refreshToken'>>,
): string | null {
  if (provider === 'cloudflare_email') {
    const accountIds = [
      ...new Set(
        (externalAccount.accounts ?? [])
          .map((account) => account.id?.trim())
          .filter((id): id is string => Boolean(id)),
      ),
    ].sort();
    if (accountIds.length > 0) return accountIds.join(',');
    const fallback = bundle?.accountId?.trim();
    return fallback || null;
  }
  const accountId = bundle?.accountId?.trim();
  if (accountId) return accountId;
  if (bundle?.refreshToken) {
    const digest = crypto.createHash('sha256').update(bundle.refreshToken).digest('hex');
    return `oauth:${digest.slice(0, 32)}`;
  }
  if (bundle?.accessToken) {
    const digest = crypto.createHash('sha256').update(bundle.accessToken).digest('hex');
    return `key:${digest.slice(0, 32)}`;
  }
  return null;
}

function newOAuthCleanupUid(): string {
  return `email_cleanup_${crypto.randomUUID().replaceAll('-', '')}`;
}

function encryptEmailCleanupToken(token: string): string {
  const ciphertext = encrypt(JSON.stringify({ token }));
  if (!ciphertext) {
    throw new EmailIntegrationError(
      'credential_encrypt_failed',
      'Provider credentials could not be encrypted.',
      500,
    );
  }
  return ciphertext;
}

function decryptEmailCleanupToken(
  ciphertext: string | null,
  ciphertextKeyId: string | null,
): string | null {
  const plaintext = decrypt(ciphertext, ciphertextKeyId);
  if (!plaintext) return null;
  try {
    const parsed = JSON.parse(plaintext) as { token?: unknown };
    return typeof parsed.token === 'string' && parsed.token.length > 0 ? parsed.token : null;
  } catch {
    return null;
  }
}

export async function recordEmailOAuthCleanup(input: {
  orgId: string;
  provider: EmailProviderName;
  token: string;
  tokenType: 'refresh_token' | 'access_token';
  auditActorEmail: string;
}): Promise<void> {
  await systemDb.transaction(async (tx) => {
    const [row] = await tx
      .insert(emailOAuthCleanups)
      .values({
        cleanupUid: newOAuthCleanupUid(),
        orgId: input.orgId,
        provider: input.provider,
        tokenType: input.tokenType,
        encryptedToken: encryptEmailCleanupToken(input.token),
        ciphertextKeyId: currentCiphertextKeyId(),
        status: 'revocation_failed',
        lastError: 'oauth_revoke_failed',
      })
      .returning({ id: emailOAuthCleanups.id });
    if (!row) {
      throw new EmailIntegrationError(
        'oauth_cleanup_record_failed',
        'OAuth grant cleanup could not be recorded.',
        503,
      );
    }
    await insertTransactionalCredentialAudit(tx, {
      actor: { userId: null, email: input.auditActorEmail },
      auditScope: 'tenant',
      orgId: input.orgId,
      action: 'email.oauth_callback_cleanup_pending',
      targetType: 'email_oauth_cleanup',
      targetId: row.id,
      metadata: { provider: input.provider, token_type: input.tokenType },
    });
  });
}

export async function retryEmailOAuthCleanups(
  orgId: string,
  auditActorEmail: string,
): Promise<void> {
  const rows = await systemDb
    .select()
    .from(emailOAuthCleanups)
    .where(
      and(eq(emailOAuthCleanups.orgId, orgId), eq(emailOAuthCleanups.status, 'revocation_failed')),
    );
  let failed = false;
  for (const row of rows) {
    const token = decryptEmailCleanupToken(row.encryptedToken, row.ciphertextKeyId);
    if (!token) {
      failed = true;
      continue;
    }
    let providerRevoke: 'revoked' | 'already_revoked';
    try {
      providerRevoke = await revokeEmailOAuthToken(
        row.provider as EmailProviderName,
        token,
        row.tokenType as 'refresh_token' | 'access_token',
      );
    } catch {
      failed = true;
      continue;
    }
    await systemDb.transaction(async (tx) => {
      const [updated] = await tx
        .update(emailOAuthCleanups)
        .set({
          status: 'disconnected',
          encryptedToken: null,
          ciphertextKeyId: null,
          resolvedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(emailOAuthCleanups.id, row.id),
            eq(emailOAuthCleanups.orgId, orgId),
            eq(emailOAuthCleanups.status, 'revocation_failed'),
          ),
        )
        .returning({ id: emailOAuthCleanups.id });
      if (!updated) return;
      await insertTransactionalCredentialAudit(tx, {
        actor: { userId: null, email: auditActorEmail },
        auditScope: 'tenant',
        orgId,
        action: 'email.oauth_callback_cleanup_disconnected',
        targetType: 'email_oauth_cleanup',
        targetId: row.id,
        metadata: { provider: row.provider, provider_revoke: providerRevoke },
      });
    });
  }
  if (failed) {
    throw new EmailIntegrationError(
      'oauth_revoke_pending',
      'Email OAuth grant cleanup is still pending. Retry cleanup.',
      503,
    );
  }
}

function sameApiTokenGrant(
  current: EmailCredentialBundle,
  candidate: EmailCredentialBundle,
): boolean {
  return (
    current.accessToken === candidate.accessToken &&
    current.tokenType.toLowerCase() === candidate.tokenType.toLowerCase() &&
    (current.accountId ?? null) === (candidate.accountId ?? null) &&
    [...current.scope].sort().join('\n') === [...candidate.scope].sort().join('\n')
  );
}

function bearerHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
    'User-Agent': 'arcops/1.0',
  };
}

async function providerJson(
  url: string,
  accessToken: string,
): Promise<{ response: Response; json: unknown }> {
  const response = await providerReadFetch(
    url,
    {
      headers: bearerHeaders(accessToken),
    },
    { timeoutMs: PROVIDER_TIMEOUT_MS },
  );
  let json: unknown;
  try {
    json = await readBoundedJson(response, MAX_HEALTH_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof ProviderResponseTooLargeError) {
      throw new EmailIntegrationError(
        'provider_health_failed',
        'Provider returned an oversized health response.',
        502,
      );
    }
    throw error;
  }
  if (!response.ok) {
    const record =
      json && typeof json === 'object' && !Array.isArray(json)
        ? (json as Record<string, unknown>)
        : null;
    const errors = Array.isArray(record?.errors) ? record.errors : [];
    const firstError =
      errors[0] && typeof errors[0] === 'object' && !Array.isArray(errors[0])
        ? (errors[0] as Record<string, unknown>)
        : null;
    const providerMessage =
      typeof record?.message === 'string' && record.message.length <= 2_000
        ? record.message
        : typeof firstError?.message === 'string' && firstError.message.length <= 2_000
          ? firstError.message
          : null;
    throw new EmailIntegrationError(
      response.status === 401 || response.status === 403
        ? 'provider_auth_rejected'
        : 'provider_health_failed',
      providerMessage || `Provider returned HTTP ${response.status}.`,
      502,
    );
  }
  return { response, json };
}

function boundedHeader(response: Response, name: string): string | undefined {
  const value = response.headers.get(name)?.trim();
  return value ? value.slice(0, 200) : undefined;
}

function numericHeader(response: Response, name: string): number | undefined {
  const raw = response.headers.get(name)?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

function providerResponseMetadata(
  provider: EmailProviderName,
  response: Response,
): Pick<EmailConnectionExternalAccount, 'quota' | 'rateLimit'> {
  if (provider === 'resend') {
    const dailyUsed = boundedHeader(response, 'x-resend-daily-quota');
    const monthlyUsed = boundedHeader(response, 'x-resend-monthly-quota');
    const limit = numericHeader(response, 'ratelimit-limit');
    const remaining = numericHeader(response, 'ratelimit-remaining');
    const resetSeconds = numericHeader(response, 'ratelimit-reset');
    return {
      ...(dailyUsed || monthlyUsed
        ? {
            quota: {
              source: 'provider_headers' as const,
              ...(dailyUsed ? { dailyUsed } : {}),
              ...(monthlyUsed ? { monthlyUsed } : {}),
            },
          }
        : {}),
      ...(limit != null || remaining != null || resetSeconds != null
        ? {
            rateLimit: {
              ...(limit != null ? { limit } : {}),
              ...(remaining != null ? { remaining } : {}),
              ...(resetSeconds != null ? { resetSeconds } : {}),
            },
          }
        : {}),
    };
  }
  const state = boundedHeader(response, 'ratelimit');
  const policy = boundedHeader(response, 'ratelimit-policy');
  return state || policy
    ? { rateLimit: { ...(state ? { state } : {}), ...(policy ? { policy } : {}) } }
    : {};
}

export async function discoverExternalAccount(
  provider: EmailProviderName,
  accessToken: string,
): Promise<EmailConnectionExternalAccount> {
  if (provider === 'resend') {
    const { response, json } = await providerJson(
      'https://api.resend.com/domains?limit=1',
      accessToken,
    );
    if (
      !json ||
      typeof json !== 'object' ||
      Array.isArray(json) ||
      !Array.isArray((json as Record<string, unknown>).data)
    ) {
      throw new EmailIntegrationError(
        'provider_health_failed',
        'Resend returned an invalid health response.',
        502,
      );
    }
    return { label: 'Resend account', ...providerResponseMetadata(provider, response) };
  }
  const { accounts, response } = await listCloudflareAccounts(accessToken);
  return {
    label: accounts.length === 1 ? accounts[0]?.name : 'Cloudflare accounts',
    accounts: accounts
      .filter((account) => typeof account?.id === 'string' && typeof account?.name === 'string')
      .map((account) => ({ id: account.id, name: account.name })),
    ...providerResponseMetadata(provider, response),
  };
}

export function presentEmailConnection(
  row: ConnectionRow,
  channelCounts: { send: number; receive: number } = { send: 0, receive: 0 },
  boundSiteCount = 0,
) {
  return {
    connection_uid: row.connectionUid,
    provider: row.provider,
    auth_mode: row.authMode,
    provider_account_key: row.providerAccountKey ?? null,
    account_label: row.externalAccountJson?.label ?? null,
    accounts: row.externalAccountJson?.accounts ?? [],
    bound_site_count: boundSiteCount,
    scopes: row.scopesJson,
    token_expires_at: row.tokenExpiresAt,
    external_account: row.externalAccountJson,
    status: row.status,
    health: {
      status: row.lastHealthStatus,
      checked_at: row.lastHealthCheckAt,
      error: row.lastHealthError,
    },
    channels: channelCounts,
    connected_at: row.createdAt,
    updated_at: row.updatedAt,
    disconnected_at: row.disconnectedAt,
  };
}

export async function listEmailConnections(orgId: string) {
  const rows = await systemDb
    .select()
    .from(emailProviderConnections)
    .where(
      and(
        eq(emailProviderConnections.orgId, orgId),
        ne(emailProviderConnections.status, 'disconnected'),
      ),
    )
    .orderBy(emailProviderConnections.createdAt, emailProviderConnections.id);
  const ids = rows.map((row) => row.id);
  const channels = ids.length
    ? await systemDb
        .select({
          connectionId: emailSiteChannels.connectionId,
          siteId: emailSiteChannels.siteId,
          direction: emailSiteChannels.direction,
        })
        .from(emailSiteChannels)
        .where(
          and(
            eq(emailSiteChannels.orgId, orgId),
            inArray(emailSiteChannels.connectionId, ids),
            ne(emailSiteChannels.status, 'disabled'),
          ),
        )
    : [];
  return rows.map((row) => {
    const boundSites = new Set<number>();
    const counts = channels.reduce(
      (acc, channel) => {
        if (channel.connectionId === row.id) {
          boundSites.add(channel.siteId);
          if (channel.direction === 'send' || channel.direction === 'receive') {
            acc[channel.direction] += 1;
          }
        }
        return acc;
      },
      { send: 0, receive: 0 },
    );
    return presentEmailConnection(row, counts, boundSites.size);
  });
}

export async function findEmailConnection(
  orgId: string,
  connectionUid: string,
): Promise<ConnectionRow | null> {
  const [row] = await systemDb
    .select()
    .from(emailProviderConnections)
    .where(
      and(
        eq(emailProviderConnections.orgId, orgId),
        eq(emailProviderConnections.connectionUid, connectionUid),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function findWebhookEmailConnection(
  connectionUid: string,
  provider: EmailProviderName,
): Promise<ConnectionRow | null> {
  const [row] = await systemDb
    .select()
    .from(emailProviderConnections)
    .where(
      and(
        eq(emailProviderConnections.connectionUid, connectionUid),
        eq(emailProviderConnections.provider, provider),
        inArray(emailProviderConnections.status, [
          'active',
          'reconnect_required',
          'error',
          'disconnected',
        ]),
        isNotNull(emailProviderConnections.encryptedCredentials),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function listEmailConnectionResources(input: {
  orgId: string;
  connectionUid: string;
  accountId?: string;
}) {
  const access = await connectionAccessToken({
    orgId: input.orgId,
    connectionUid: input.connectionUid,
  });
  if (access.connection.provider === 'resend') {
    return { provider: 'resend' as const, zones: [] };
  }
  if (!input.accountId) {
    throw new EmailIntegrationError(
      'cloudflare_account_required',
      'Select a Cloudflare account before loading zones.',
      422,
    );
  }
  const grantedAccounts = access.connection.externalAccountJson?.accounts ?? [];
  if (!grantedAccounts.some((account) => account.id === input.accountId)) {
    throw new EmailIntegrationError(
      'cloudflare_account_not_granted',
      'The selected Cloudflare account is outside this OAuth grant.',
      403,
    );
  }
  const zones = await listCloudflareZones({
    accessToken: access.accessToken,
    accountId: input.accountId,
  });
  return {
    provider: 'cloudflare_email' as const,
    zones: zones.map((zone) => ({ id: zone.id, name: zone.name, account_id: zone.account.id })),
  };
}

export async function saveOAuthEmailConnection(input: {
  orgId: string;
  userId: string;
  provider: EmailProviderName;
  bundle: OAuthTokenBundle;
  expectedAuthorizationVersion: number;
  targetConnectionUid?: string | null;
  auditActorEmail: string;
}): Promise<ConnectionRow> {
  const externalAccount = await discoverExternalAccount(input.provider, input.bundle.accessToken);
  const providerAccountKey = deriveEmailProviderAccountKey(
    input.provider,
    externalAccount,
    input.bundle,
  );
  const targetConnectionUid =
    typeof input.targetConnectionUid === 'string' && input.targetConnectionUid.trim()
      ? input.targetConnectionUid.trim()
      : null;
  const reauthorization = await prepareEmailReauthorization({
    orgId: input.orgId,
    provider: input.provider,
    accessToken: input.bundle.accessToken,
    scopes: input.bundle.scope,
    externalAccount,
    connectionUid: targetConnectionUid,
    providerAccountKey: targetConnectionUid ? null : providerAccountKey,
  });
  return systemDb.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(
        hashtext(${`email-connection:${input.orgId}:${input.provider}`})
      )
    `);
    if (reauthorization) {
      await tx.execute(sql`
        SELECT pg_advisory_xact_lock(
          hashtext(${emailConnectionMutationLockKey(input.orgId, reauthorization.connectionId)})
        )
      `);
    }
    const [existing] = targetConnectionUid
      ? await tx
          .select({
            id: emailProviderConnections.id,
            connectionUid: emailProviderConnections.connectionUid,
            providerAccountKey: emailProviderConnections.providerAccountKey,
            status: emailProviderConnections.status,
            encryptedCredentials: emailProviderConnections.encryptedCredentials,
            ciphertextKeyId: emailProviderConnections.ciphertextKeyId,
            authorizationVersion: emailProviderConnections.authorizationVersion,
            credentialVersion: emailProviderConnections.credentialVersion,
          })
          .from(emailProviderConnections)
          .where(
            and(
              eq(emailProviderConnections.orgId, input.orgId),
              eq(emailProviderConnections.provider, input.provider),
              eq(emailProviderConnections.connectionUid, targetConnectionUid),
            ),
          )
          .for('update')
          .limit(1)
      : providerAccountKey
        ? await tx
            .select({
              id: emailProviderConnections.id,
              connectionUid: emailProviderConnections.connectionUid,
              providerAccountKey: emailProviderConnections.providerAccountKey,
              status: emailProviderConnections.status,
              encryptedCredentials: emailProviderConnections.encryptedCredentials,
              ciphertextKeyId: emailProviderConnections.ciphertextKeyId,
              authorizationVersion: emailProviderConnections.authorizationVersion,
              credentialVersion: emailProviderConnections.credentialVersion,
            })
            .from(emailProviderConnections)
            .where(
              and(
                eq(emailProviderConnections.orgId, input.orgId),
                eq(emailProviderConnections.provider, input.provider),
                eq(emailProviderConnections.providerAccountKey, providerAccountKey),
                ne(emailProviderConnections.status, 'disconnected'),
              ),
            )
            .for('update')
            .limit(1)
        : [];
    if (targetConnectionUid && !existing) {
      throw new EmailIntegrationError(
        'connection_not_found',
        'Provider connection was not found.',
        404,
      );
    }
    if (existing && !reauthorization) {
      await tx.execute(sql`
        SELECT pg_advisory_xact_lock(
          hashtext(${emailConnectionMutationLockKey(input.orgId, existing.id)})
        )
      `);
    }
    let purpose: 'connect' | 'reauthorize';
    if (targetConnectionUid) {
      const targetPurpose = oauthGrantPurposeForStatus(
        existing?.status as IntegrationGrantStatus | null | undefined,
      );
      if (!targetPurpose) {
        throw new EmailIntegrationError(
          'connection_disconnect_required',
          'The current provider grant cannot accept this authorization.',
          409,
        );
      }
      if ((existing?.authorizationVersion ?? 1) !== input.expectedAuthorizationVersion) {
        throw new EmailIntegrationError(
          'oauth_callback_stale',
          'This OAuth callback belongs to a retired authorization generation.',
          409,
        );
      }
      purpose = targetPurpose;
      if (providerAccountKey) {
        const [colliding] = await tx
          .select({ id: emailProviderConnections.id })
          .from(emailProviderConnections)
          .where(
            and(
              eq(emailProviderConnections.orgId, input.orgId),
              eq(emailProviderConnections.provider, input.provider),
              eq(emailProviderConnections.providerAccountKey, providerAccountKey),
              ne(emailProviderConnections.id, existing!.id),
              ne(emailProviderConnections.status, 'disconnected'),
            ),
          )
          .for('update')
          .limit(1);
        if (colliding) {
          throw new EmailIntegrationError(
            'connection_account_already_exists',
            'This provider account is already connected in this workspace.',
            409,
          );
        }
      }
    } else if (existing) {
      if (
        existing.status === 'disconnecting' ||
        existing.status === 'revocation_failed' ||
        existing.status === 'error'
      ) {
        throw new EmailIntegrationError(
          'connection_disconnect_required',
          'The current provider grant cannot accept this authorization.',
          409,
        );
      }
      purpose = 'reauthorize';
    } else {
      purpose = 'connect';
    }
    if (purpose === 'reauthorize') {
      if (
        !existing ||
        !reauthorization ||
        reauthorization.connectionId !== existing.id ||
        reauthorization.connectionUid !== existing.connectionUid ||
        reauthorization.authorizationVersion !== existing.authorizationVersion
      ) {
        throw new EmailIntegrationError(
          'oauth_callback_stale',
          'The provider connection changed while the new authorization was being checked.',
          409,
        );
      }
      const currentChannels = await tx
        .select({
          id: emailSiteChannels.id,
          channelUid: emailSiteChannels.channelUid,
          bindingVersion: emailSiteChannels.bindingVersion,
          status: emailSiteChannels.status,
          domain: emailSiteChannels.domain,
          providerResourceJson: emailSiteChannels.providerResourceJson,
        })
        .from(emailSiteChannels)
        .where(
          and(
            eq(emailSiteChannels.orgId, input.orgId),
            eq(emailSiteChannels.connectionId, existing.id),
            eq(emailSiteChannels.status, 'active'),
          ),
        );
      if (emailChannelFingerprint(currentChannels) !== reauthorization.channelFingerprint) {
        throw new EmailIntegrationError(
          'grant_binding_mismatch',
          'Email bindings changed while the new authorization was being checked. Review and retry.',
          409,
        );
      }
    } else if (reauthorization) {
      throw new EmailIntegrationError(
        'oauth_callback_stale',
        'The provider connection changed while the new authorization was being checked.',
        409,
      );
    }
    const existingCredentials = existing?.encryptedCredentials
      ? decryptEmailWebhookCredentials(existing.encryptedCredentials, existing.ciphertextKeyId)
      : null;
    const credentials: OAuthTokenBundle = {
      ...input.bundle,
      ...(existingCredentials?.webhookId ? { webhookId: existingCredentials.webhookId } : {}),
      ...(existingCredentials?.webhookSigningSecret
        ? { webhookSigningSecret: existingCredentials.webhookSigningSecret }
        : {}),
      ...(existingCredentials?.previousWebhookSecrets?.length
        ? { previousWebhookSecrets: existingCredentials.previousWebhookSecrets }
        : {}),
    };
    const encryptedCredentials = encryptEmailCredentials(credentials);
    const tokenExpiresAt = credentials.expiresAt ? new Date(credentials.expiresAt) : null;
    const [row] = existing
      ? await tx
          .update(emailProviderConnections)
          .set({
            authMode: 'oauth',
            providerAccountKey: providerAccountKey ?? existing.providerAccountKey ?? null,
            encryptedCredentials,
            ciphertextKeyId: currentCiphertextKeyId(),
            scopesJson: credentials.scope,
            tokenExpiresAt,
            externalAccountJson: externalAccount,
            authorizationVersion: sql`${emailProviderConnections.authorizationVersion} + 1`,
            credentialVersion: sql`${emailProviderConnections.credentialVersion} + 1`,
            status: 'active',
            lastHealthCheckAt: new Date(),
            lastHealthStatus: 'ok',
            lastHealthError: null,
            createdByUserId: input.userId,
            disconnectedAt: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(emailProviderConnections.orgId, input.orgId),
              eq(emailProviderConnections.id, existing.id),
              eq(emailProviderConnections.authorizationVersion, existing.authorizationVersion),
            ),
          )
          .returning()
      : await tx
          .insert(emailProviderConnections)
          .values({
            connectionUid: newConnectionUid(),
            orgId: input.orgId,
            provider: input.provider,
            providerAccountKey,
            authMode: 'oauth',
            encryptedCredentials,
            ciphertextKeyId: currentCiphertextKeyId(),
            scopesJson: credentials.scope,
            tokenExpiresAt,
            externalAccountJson: externalAccount,
            authorizationVersion: 1,
            status: 'active',
            lastHealthCheckAt: new Date(),
            lastHealthStatus: 'ok',
            lastHealthError: null,
            createdByUserId: input.userId,
            disconnectedAt: null,
            updatedAt: new Date(),
          })
          .returning();
    if (!row) {
      throw new EmailIntegrationError(
        'connection_save_failed',
        'Provider connection was not saved.',
        500,
      );
    }
    if (
      purpose === 'reauthorize' &&
      input.provider === 'cloudflare_email' &&
      existingCredentials?.webhookSigningSecret
    ) {
      await tx
        .update(emailSiteChannels)
        .set({
          providerResourceJson: sql`
            CASE
              WHEN ${emailSiteChannels.providerResourceJson} ? 'workerName'
                THEN jsonb_set(
                  COALESCE(${emailSiteChannels.providerResourceJson}, '{}'::jsonb),
                  '{workerSecretAuthorizationVersion}',
                  to_jsonb(${row.authorizationVersion}::integer),
                  true
                )
              ELSE ${emailSiteChannels.providerResourceJson}
            END
          `,
        })
        .where(
          and(
            eq(emailSiteChannels.orgId, input.orgId),
            eq(emailSiteChannels.connectionId, row.id),
            eq(emailSiteChannels.status, 'active'),
          ),
        );
    }
    await insertTransactionalCredentialAudit(tx, {
      actor: { userId: null, email: input.auditActorEmail },
      auditScope: 'tenant',
      orgId: input.orgId,
      action:
        purpose === 'reauthorize' ? 'email.connection_reauthorized' : 'email.connection_connected',
      targetType: 'email_provider_connection',
      targetId: row.connectionUid,
      metadata: {
        provider: input.provider,
        auth_mode: 'oauth',
        scopes: input.bundle.scope,
        ...(purpose === 'reauthorize' && existing
          ? {
              old_authorization_version: existing.authorizationVersion,
              new_authorization_version: row.authorizationVersion,
              old_credential_version: existing.credentialVersion,
              new_credential_version: row.credentialVersion,
            }
          : {}),
      },
    });
    return row;
  });
}

export async function saveApiTokenEmailConnection(input: {
  orgId: string;
  userId: string;
  provider: EmailProviderName;
  bundle: EmailCredentialBundle;
  externalAccount: EmailConnectionExternalAccount;
}): Promise<ConnectionRow> {
  const providerAccountKey = deriveEmailProviderAccountKey(
    input.provider,
    input.externalAccount,
    input.bundle,
  );
  return systemDb.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(
        hashtext(${`email-connection:${input.orgId}:${input.provider}`})
      )
    `);
    const activeOrPendingCandidates = await tx
      .select()
      .from(emailProviderConnections)
      .where(
        and(
          eq(emailProviderConnections.orgId, input.orgId),
          eq(emailProviderConnections.provider, input.provider),
          ne(emailProviderConnections.status, 'disconnected'),
        ),
      )
      .for('update');
    const existing =
      (providerAccountKey
        ? activeOrPendingCandidates.find((row) => row.providerAccountKey === providerAccountKey)
        : undefined) ??
      (input.provider === 'resend'
        ? activeOrPendingCandidates.find(
            (row) =>
              row.authMode === 'api_token' &&
              (row.providerAccountKey === null || row.providerAccountKey === row.connectionUid) &&
              sameApiTokenGrant(
                decryptEmailCredentials(row.encryptedCredentials, row.ciphertextKeyId),
                input.bundle,
              ),
          )
        : undefined) ??
      (providerAccountKey ? undefined : activeOrPendingCandidates[0]);
    if (existing?.status === 'active') {
      // Legacy adoption saves the workspace grant before creating draft site
      // channels. If that later transaction is interrupted, an exact retry
      // must be able to finish instead of becoming permanently blocked by the
      // active row it created. A different token/account still requires an
      // explicit disconnect so adoption can never overwrite a live grant.
      if (
        existing.authMode === 'api_token' &&
        sameApiTokenGrant(
          decryptEmailCredentials(existing.encryptedCredentials, existing.ciphertextKeyId),
          input.bundle,
        )
      ) {
        if (providerAccountKey && existing.providerAccountKey !== providerAccountKey) {
          const [refreshed] = await tx
            .update(emailProviderConnections)
            .set({ providerAccountKey, updatedAt: new Date() })
            .where(eq(emailProviderConnections.id, existing.id))
            .returning();
          if (refreshed) return refreshed;
        }
        return existing;
      }
      throw new EmailIntegrationError(
        'connection_already_active',
        'Disconnect the active provider connection before adopting legacy credentials.',
        409,
      );
    }
    if (
      existing &&
      oauthGrantPurposeForStatus(existing.status as IntegrationGrantStatus) !== 'connect'
    ) {
      throw new EmailIntegrationError(
        'connection_disconnect_required',
        'Finish disconnecting the current provider grant before adopting legacy credentials.',
        409,
      );
    }
    const existingWebhookCredentials = existing?.encryptedCredentials
      ? decryptEmailWebhookCredentials(existing.encryptedCredentials, existing.ciphertextKeyId)
      : null;
    const credentials: EmailCredentialBundle = {
      ...input.bundle,
      ...(input.provider === 'resend' && existingWebhookCredentials?.webhookId
        ? { webhookId: existingWebhookCredentials.webhookId }
        : {}),
      ...(input.provider === 'resend' && existingWebhookCredentials?.webhookSigningSecret
        ? { webhookSigningSecret: existingWebhookCredentials.webhookSigningSecret }
        : {}),
      ...(input.provider === 'resend' && existingWebhookCredentials?.previousWebhookSecrets?.length
        ? { previousWebhookSecrets: existingWebhookCredentials.previousWebhookSecrets }
        : {}),
    };
    const encryptedCredentials = encryptEmailCredentials(credentials);
    const [row] = existing
      ? await tx
          .update(emailProviderConnections)
          .set({
            providerAccountKey,
            authMode: 'api_token',
            encryptedCredentials,
            ciphertextKeyId: currentCiphertextKeyId(),
            scopesJson: input.bundle.scope,
            externalAccountJson: input.externalAccount,
            authorizationVersion: existing.authorizationVersion + 1,
            credentialVersion: existing.credentialVersion + 1,
            status: 'active',
            lastHealthStatus: 'unknown',
            lastHealthError: null,
            createdByUserId: input.userId,
            disconnectedAt: null,
            updatedAt: new Date(),
          })
          .where(eq(emailProviderConnections.id, existing.id))
          .returning()
      : await tx
          .insert(emailProviderConnections)
          .values({
            connectionUid: newConnectionUid(),
            orgId: input.orgId,
            provider: input.provider,
            providerAccountKey,
            authMode: 'api_token',
            encryptedCredentials,
            ciphertextKeyId: currentCiphertextKeyId(),
            scopesJson: input.bundle.scope,
            externalAccountJson: input.externalAccount,
            authorizationVersion: 1,
            status: 'active',
            lastHealthStatus: 'unknown',
            createdByUserId: input.userId,
            disconnectedAt: null,
            updatedAt: new Date(),
          })
          .returning();
    if (!row) {
      throw new EmailIntegrationError(
        'connection_save_failed',
        'Provider connection was not saved.',
        500,
      );
    }
    return row;
  });
}

function tokenNeedsRefresh(row: ConnectionRow, bundle: EmailCredentialBundle): boolean {
  const expiresAt = bundle.expiresAt
    ? new Date(bundle.expiresAt).getTime()
    : row.tokenExpiresAt?.getTime();
  return (
    typeof expiresAt === 'number' &&
    Number.isFinite(expiresAt) &&
    expiresAt <= Date.now() + REFRESH_SKEW_MS
  );
}

export async function connectionAccessToken(input: {
  orgId: string;
  connectionUid: string;
}): Promise<{
  connection: ConnectionRow;
  accessToken: string;
  credentials: EmailCredentialBundle;
}> {
  const refreshTarget: {
    current: { id: number; credentialVersion: number } | null;
  } = { current: null };
  try {
    return await systemDb.transaction(async (tx) => {
      const [connection] = await tx
        .select()
        .from(emailProviderConnections)
        .where(
          and(
            eq(emailProviderConnections.orgId, input.orgId),
            eq(emailProviderConnections.connectionUid, input.connectionUid),
          ),
        )
        .for('update')
        .limit(1);
      if (!connection) {
        throw new EmailIntegrationError(
          'connection_not_found',
          'Provider connection was not found.',
          404,
        );
      }
      if (connection.status !== 'active') {
        throw new EmailIntegrationError(
          'connection_not_active',
          'Provider connection must be reconnected before it can be used.',
          409,
        );
      }
      let credentials = decryptEmailCredentials(
        connection.encryptedCredentials,
        connection.ciphertextKeyId,
      );
      if (connection.authMode === 'oauth' && tokenNeedsRefresh(connection, credentials)) {
        refreshTarget.current = {
          id: connection.id,
          credentialVersion: connection.credentialVersion,
        };
        if (!credentials.refreshToken) {
          throw new EmailIntegrationError(
            'connection_refresh_unavailable',
            'Provider connection has expired and cannot be refreshed.',
            409,
          );
        }
        const refreshed = await refreshEmailOAuthToken(
          connection.provider as EmailProviderName,
          credentials.refreshToken,
          credentials.scope,
        );
        const currentWithoutExpiry = { ...credentials };
        delete currentWithoutExpiry.expiresAt;
        credentials = {
          ...currentWithoutExpiry,
          ...refreshed,
          refreshToken: refreshed.refreshToken || credentials.refreshToken,
          webhookId: credentials.webhookId,
          webhookSigningSecret: credentials.webhookSigningSecret,
          previousWebhookSecrets: credentials.previousWebhookSecrets,
        };
        const tokenExpiresAt = refreshed.expiresAt ? new Date(refreshed.expiresAt) : null;
        const [updated] = await tx
          .update(emailProviderConnections)
          .set({
            encryptedCredentials: encryptEmailCredentials(credentials),
            ciphertextKeyId: currentCiphertextKeyId(),
            scopesJson: credentials.scope,
            tokenExpiresAt,
            credentialVersion: connection.credentialVersion + 1,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(emailProviderConnections.orgId, input.orgId),
              eq(emailProviderConnections.id, connection.id),
              eq(emailProviderConnections.credentialVersion, connection.credentialVersion),
              eq(emailProviderConnections.authorizationVersion, connection.authorizationVersion),
              eq(emailProviderConnections.status, 'active'),
            ),
          )
          .returning();
        if (!updated) {
          throw new EmailIntegrationError(
            'connection_refresh_race',
            'Provider token refresh was not saved.',
            500,
          );
        }
        return { connection: updated, accessToken: credentials.accessToken, credentials };
      }
      return { connection, accessToken: credentials.accessToken, credentials };
    });
  } catch (error) {
    const target = refreshTarget.current;
    if (
      target &&
      error instanceof EmailIntegrationError &&
      (error.code === 'oauth_reauthorization_required' ||
        error.code === 'connection_refresh_unavailable')
    ) {
      await systemDb
        .update(emailProviderConnections)
        .set({
          status: 'reconnect_required',
          lastHealthStatus: 'fail',
          lastHealthCheckAt: new Date(),
          lastHealthError: error.code,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(emailProviderConnections.orgId, input.orgId),
            eq(emailProviderConnections.id, target.id),
            eq(emailProviderConnections.credentialVersion, target.credentialVersion),
            eq(emailProviderConnections.status, 'active'),
          ),
        );
    }
    throw error;
  }
}

export async function checkEmailConnectionHealth(orgId: string, connectionUid: string) {
  const initialConnection = await findEmailConnection(orgId, connectionUid);
  if (!initialConnection) {
    throw new EmailIntegrationError(
      'connection_not_found',
      'Provider connection was not found.',
      404,
    );
  }
  let access: Awaited<ReturnType<typeof connectionAccessToken>>;
  try {
    access = await connectionAccessToken({ orgId, connectionUid });
  } catch (error) {
    if (
      error instanceof EmailIntegrationError &&
      [
        'oauth_provider_unavailable',
        'oauth_reauthorization_required',
        'connection_refresh_unavailable',
      ].includes(error.code)
    ) {
      const [updated] = await systemDb
        .update(emailProviderConnections)
        .set({
          lastHealthCheckAt: new Date(),
          lastHealthStatus: 'fail',
          lastHealthError: error.code,
          ...(error.code === 'oauth_reauthorization_required' ||
          error.code === 'connection_refresh_unavailable'
            ? { status: 'reconnect_required' }
            : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(emailProviderConnections.orgId, orgId),
            eq(emailProviderConnections.id, initialConnection.id),
            eq(emailProviderConnections.credentialVersion, initialConnection.credentialVersion),
            eq(emailProviderConnections.status, 'active'),
          ),
        )
        .returning();
      if (updated) return presentEmailConnection(updated);
      const current = await findEmailConnection(orgId, connectionUid);
      if (current) return presentEmailConnection(current);
    }
    throw error;
  }
  let status: 'ok' | 'fail' = 'ok';
  let errorCode: string | null = null;
  let externalAccount = access.connection.externalAccountJson;
  try {
    externalAccount = await discoverExternalAccount(
      access.connection.provider as EmailProviderName,
      access.accessToken,
    );
  } catch (error) {
    status = 'fail';
    errorCode = error instanceof EmailIntegrationError ? error.code : 'provider_health_failed';
  }
  const connectionStatus = errorCode === 'provider_auth_rejected' ? 'reconnect_required' : 'active';
  const [updated] = await systemDb
    .update(emailProviderConnections)
    .set({
      lastHealthCheckAt: new Date(),
      lastHealthStatus: status,
      lastHealthError: errorCode,
      status: connectionStatus,
      externalAccountJson: externalAccount,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(emailProviderConnections.orgId, orgId),
        eq(emailProviderConnections.id, access.connection.id),
        eq(emailProviderConnections.credentialVersion, access.connection.credentialVersion),
        eq(emailProviderConnections.status, 'active'),
      ),
    )
    .returning();
  if (!updated) {
    throw new EmailIntegrationError(
      'connection_changed',
      'The provider connection changed during the health check. Retry with fresh state.',
      409,
    );
  }
  return presentEmailConnection(updated);
}

export class EmailDisconnectPendingError extends EmailIntegrationError {
  constructor(
    public readonly connectionUid: string,
    public readonly provider: EmailProviderName,
    public readonly channelCounts: { send: number; receive: number },
  ) {
    super(
      'oauth_revoke_pending',
      'Local email delivery was disabled, but provider authorization revocation is still pending. Retry disconnect.',
      503,
    );
  }
}

export async function disconnectEmailConnection(
  orgId: string,
  connectionUid: string,
  auditActorEmail: string,
) {
  const initialConnection = await findEmailConnection(orgId, connectionUid);
  if (!initialConnection) {
    throw new EmailIntegrationError(
      'connection_not_found',
      'Provider connection was not found.',
      404,
    );
  }
  if (initialConnection.status === 'disconnected') {
    return {
      connection: presentEmailConnection(initialConnection),
      providerRevoke: 'already_disconnected' as const,
    };
  }
  const staged = await systemDb.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(
        hashtext(${emailConnectionMutationLockKey(orgId, initialConnection.id)})
      )
    `);
    const [connection] = await tx
      .select()
      .from(emailProviderConnections)
      .where(
        and(
          eq(emailProviderConnections.orgId, orgId),
          eq(emailProviderConnections.id, initialConnection.id),
          eq(emailProviderConnections.connectionUid, connectionUid),
        ),
      )
      .for('update')
      .limit(1);
    if (!connection) {
      throw new EmailIntegrationError(
        'connection_not_found',
        'Provider connection was not found.',
        404,
      );
    }
    if (connection.status === 'disconnected') {
      return {
        connection,
        credentials: null,
        channelCounts: { send: 0, receive: 0 },
        staged: false,
      };
    }
    if (
      connection.credentialVersion !== initialConnection.credentialVersion ||
      connection.authorizationVersion !== initialConnection.authorizationVersion
    ) {
      throw new EmailIntegrationError(
        'connection_disconnect_superseded',
        'A newer provider connection replaced this disconnect attempt. Review the current connection state.',
        409,
      );
    }
    if (connection.status !== 'disconnecting' && connection.status !== 'revocation_failed') {
      const inFlight = (await tx.execute(sql`
        SELECT d.id
        FROM inbox_outbound_deliveries d
        WHERE d.org_id = ${orgId}
          AND d.status = 'sending'
          AND d.started_at IS NOT NULL
          AND left(
            d.provider_binding_key,
            length('v2:' || ${connection.connectionUid} || ':')
          ) = 'v2:' || ${connection.connectionUid} || ':'
        LIMIT 1
        FOR UPDATE
      `)) as unknown as Array<{ id: number }>;
      if (inFlight.length > 0) {
        throw new EmailIntegrationError(
          'email_delivery_in_progress',
          'Wait for the active email delivery to finish before disconnecting this provider.',
          409,
        );
      }
    }
    const boundChannels = await tx
      .select({ id: emailSiteChannels.id, direction: emailSiteChannels.direction })
      .from(emailSiteChannels)
      .where(
        and(
          eq(emailSiteChannels.orgId, orgId),
          eq(emailSiteChannels.connectionId, connection.id),
          ne(emailSiteChannels.status, 'disabled'),
        ),
      );
    const channelCounts = boundChannels.reduce(
      (counts, channel) => {
        if (channel.direction === 'send' || channel.direction === 'receive')
          counts[channel.direction] += 1;
        return counts;
      },
      { send: 0, receive: 0 },
    );
    const credentials = decryptEmailCredentials(
      connection.encryptedCredentials,
      connection.ciphertextKeyId,
    );
    if (connection.status !== 'disconnecting' && connection.status !== 'revocation_failed') {
      await tx
        .update(emailSiteChannels)
        .set({
          status: 'disabled',
          bindingVersion: sql`${emailSiteChannels.bindingVersion} + 1`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(emailSiteChannels.orgId, orgId),
            eq(emailSiteChannels.connectionId, connection.id),
            ne(emailSiteChannels.status, 'disabled'),
          ),
        );
      // Deactivate every receiving address under the bound channels in the
      // same transaction, so a disconnected Workspace grant can never keep
      // ingesting new mail even before the channel gate below is hit.
      await tx
        .update(emailReceiveAddresses)
        .set({ desiredEnabled: false, status: 'disabled', updatedAt: new Date() })
        .where(
          and(
            eq(emailReceiveAddresses.orgId, orgId),
            inArray(
              emailReceiveAddresses.channelId,
              boundChannels.map((channel) => channel.id),
            ),
          ),
        );
      const [updated] = await tx
        .update(emailProviderConnections)
        .set({
          status: 'disconnecting',
          lastHealthStatus: 'fail',
          lastHealthCheckAt: new Date(),
          lastHealthError: 'oauth_revoke_pending',
          authorizationVersion: sql`${emailProviderConnections.authorizationVersion} + 1`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(emailProviderConnections.orgId, orgId),
            eq(emailProviderConnections.id, connection.id),
            eq(emailProviderConnections.credentialVersion, connection.credentialVersion),
            eq(emailProviderConnections.authorizationVersion, connection.authorizationVersion),
            eq(emailProviderConnections.status, connection.status),
          ),
        )
        .returning();
      if (!updated) {
        throw new EmailIntegrationError(
          'connection_changed',
          'Provider credentials changed before disconnect could begin.',
          409,
        );
      }
      await insertTransactionalCredentialAudit(tx, {
        actor: { userId: null, email: auditActorEmail },
        auditScope: 'tenant',
        orgId,
        action: 'email.connection_disconnect_started',
        targetType: 'email_provider_connection',
        targetId: connection.connectionUid,
      });
      return { connection: updated, credentials, channelCounts, staged: true };
    }
    return { connection, credentials, channelCounts, staged: false };
  });
  const { connection, credentials, channelCounts } = staged;
  if (!credentials)
    return {
      connection: presentEmailConnection(connection, channelCounts),
      providerRevoke: 'already_disconnected' as const,
    };
  let providerRevoke: 'revoked' | 'already_revoked' | 'provider_console_required' =
    'provider_console_required';
  if (connection.authMode === 'oauth') {
    try {
      providerRevoke = await revokeEmailOAuthToken(
        connection.provider as EmailProviderName,
        credentials.refreshToken || credentials.accessToken,
        credentials.refreshToken ? 'refresh_token' : 'access_token',
      );
    } catch {
      const failureRecorded = await systemDb.transaction(async (tx) => {
        const [failed] = await tx
          .update(emailProviderConnections)
          .set({
            status: 'revocation_failed',
            lastHealthStatus: 'fail',
            lastHealthCheckAt: new Date(),
            lastHealthError: 'oauth_revoke_failed',
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(emailProviderConnections.orgId, orgId),
              eq(emailProviderConnections.id, connection.id),
              eq(emailProviderConnections.authorizationVersion, connection.authorizationVersion),
              inArray(emailProviderConnections.status, ['disconnecting', 'revocation_failed']),
            ),
          )
          .returning({ id: emailProviderConnections.id });
        if (!failed) return false;
        await insertTransactionalCredentialAudit(tx, {
          actor: { userId: null, email: auditActorEmail },
          auditScope: 'tenant',
          orgId,
          action: 'email.connection_revocation_failed',
          targetType: 'email_provider_connection',
          targetId: connection.connectionUid,
          metadata: { provider_revoke: 'failed' },
        });
        return true;
      });
      if (!failureRecorded) {
        const current = await findEmailConnection(orgId, connectionUid);
        if (current?.status === 'disconnected') {
          return {
            connection: presentEmailConnection(current, { send: 0, receive: 0 }),
            providerRevoke: 'already_disconnected' as const,
          };
        }
        throw new EmailIntegrationError(
          'connection_disconnect_superseded',
          'A newer provider connection replaced this disconnect attempt. Review the current connection state.',
          409,
        );
      }
      throw new EmailDisconnectPendingError(
        connection.connectionUid,
        connection.provider as EmailProviderName,
        channelCounts,
      );
    }
  }
  const result = await systemDb.transaction(async (tx) => {
    const [updated] = await tx
      .update(emailProviderConnections)
      .set({
        status: 'disconnected',
        credentialVersion: connection.credentialVersion + 1,
        encryptedCredentials: credentials.webhookSigningSecret
          ? encryptEmailWebhookCredentials({
              kind: 'webhook_only',
              ...(credentials.webhookId ? { webhookId: credentials.webhookId } : {}),
              webhookSigningSecret: credentials.webhookSigningSecret,
              ...(credentials.previousWebhookSecrets?.length
                ? { previousWebhookSecrets: credentials.previousWebhookSecrets }
                : {}),
            })
          : null,
        ciphertextKeyId: credentials.webhookSigningSecret ? currentCiphertextKeyId() : null,
        tokenExpiresAt: null,
        lastHealthStatus: 'unknown',
        lastHealthError: null,
        disconnectedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(emailProviderConnections.orgId, orgId),
          eq(emailProviderConnections.id, connection.id),
          eq(emailProviderConnections.credentialVersion, connection.credentialVersion),
          eq(emailProviderConnections.authorizationVersion, connection.authorizationVersion),
          inArray(emailProviderConnections.status, ['disconnecting', 'revocation_failed']),
        ),
      )
      .returning();
    if (!updated) return null;
    await insertTransactionalCredentialAudit(tx, {
      actor: { userId: null, email: auditActorEmail },
      auditScope: 'tenant',
      orgId,
      action: 'email.connection_disconnected',
      targetType: 'email_provider_connection',
      targetId: updated.connectionUid,
    });
    return updated;
  });
  if (!result) {
    const current = await findEmailConnection(orgId, connectionUid);
    if (current?.status === 'disconnected') {
      return {
        connection: presentEmailConnection(current, { send: 0, receive: 0 }),
        providerRevoke: 'already_disconnected' as const,
      };
    }
    throw new EmailIntegrationError(
      'connection_disconnect_superseded',
      'A newer provider connection replaced this disconnect attempt. Review the current connection state.',
      409,
    );
  }
  return { connection: presentEmailConnection(result, channelCounts), providerRevoke };
}

export async function mergeConnectionProviderSecrets(input: {
  orgId: string;
  connectionId: number;
  expectedCredentialVersion: number;
  webhookId?: string;
  webhookSigningSecret?: string;
}): Promise<ConnectionRow> {
  return systemDb.transaction(async (tx) => {
    const [connection] = await tx
      .select()
      .from(emailProviderConnections)
      .where(
        and(
          eq(emailProviderConnections.orgId, input.orgId),
          eq(emailProviderConnections.id, input.connectionId),
          eq(emailProviderConnections.status, 'active'),
          eq(emailProviderConnections.credentialVersion, input.expectedCredentialVersion),
        ),
      )
      .for('update')
      .limit(1);
    if (
      !connection ||
      connection.status !== 'active' ||
      connection.credentialVersion !== input.expectedCredentialVersion
    ) {
      throw new EmailIntegrationError(
        'connection_changed',
        'Provider connection changed while provisioning. Reconnect and review a fresh plan.',
        409,
      );
    }
    const current = decryptEmailCredentials(
      connection.encryptedCredentials,
      connection.ciphertextKeyId,
    );
    const now = Date.now();
    const retainedPrevious = (current.previousWebhookSecrets ?? []).filter(
      (secret) => Date.parse(secret.expiresAt) > now,
    );
    if (
      connection.provider === 'resend' &&
      input.webhookSigningSecret &&
      current.webhookSigningSecret &&
      input.webhookSigningSecret !== current.webhookSigningSecret
    ) {
      retainedPrevious.unshift({
        ...(current.webhookId ? { webhookId: current.webhookId } : {}),
        signingSecret: current.webhookSigningSecret,
        expiresAt: new Date(now + PREVIOUS_WEBHOOK_SECRET_TTL_MS).toISOString(),
      });
    }
    const previousWebhookSecrets = retainedPrevious
      .filter(
        (secret, index, all) =>
          all.findIndex((candidate) => candidate.signingSecret === secret.signingSecret) === index,
      )
      .slice(0, 5);
    const credentials: EmailCredentialBundle = {
      ...current,
      ...(input.webhookId ? { webhookId: input.webhookId } : {}),
      ...(input.webhookSigningSecret ? { webhookSigningSecret: input.webhookSigningSecret } : {}),
      ...(connection.provider === 'resend' && previousWebhookSecrets.length > 0
        ? { previousWebhookSecrets }
        : { previousWebhookSecrets: undefined }),
    };
    const [row] = await tx
      .update(emailProviderConnections)
      .set({
        encryptedCredentials: encryptEmailCredentials(credentials),
        ciphertextKeyId: currentCiphertextKeyId(),
        credentialVersion: connection.credentialVersion + 1,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(emailProviderConnections.orgId, input.orgId),
          eq(emailProviderConnections.id, input.connectionId),
          eq(emailProviderConnections.status, 'active'),
          eq(emailProviderConnections.credentialVersion, input.expectedCredentialVersion),
        ),
      )
      .returning();
    if (!row) {
      throw new EmailIntegrationError(
        'connection_secret_save_failed',
        'Provider secret was not saved.',
        500,
      );
    }
    return row;
  });
}
