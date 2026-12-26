import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';
import { and, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';

import {
  appSettings,
  bingSubmissions,
  bingOAuthSessions,
  bingProviderConnections,
  bingSiteBindings,
  indexNowSiteCredentials,
  indexNowSubmissions,
  sites,
} from '@/db/schema';
import { systemDb } from '@/lib/db/tenant';
import { currentCiphertextKeyId, decrypt, encrypt } from '@/lib/crypto';
import { insertTransactionalCredentialAudit } from '@/lib/transactional-audit';
import {
  clearPlatformOAuthAppCredentials,
  readPlatformOAuthAppCredentials,
  savePlatformOAuthAppCredentials,
} from '@/lib/integration-control-plane/platform-oauth-app';
import type { IntegrationErrorCode } from '@/lib/integration-control-plane/contracts';
import { hashBingOAuthState } from '@/lib/bing-oauth-state';
import { isNonPublicIpLiteral } from '@/lib/events/url-guard';
import { utcDayKey } from '@/lib/utc-day';

const BING_AUTHORIZE_URL = 'https://www.bing.com/webmasters/OAuth/authorize';
const BING_TOKEN_URL = 'https://www.bing.com/webmasters/oauth/token';
const BING_API_BASE = 'https://www.bing.com/webmaster/api.svc/json';
const BING_SCOPE = 'webmaster.manage';
export const FETCH_TIMEOUT_MS = 20_000;
const MAX_PROVIDER_RESPONSE_BYTES = 2 * 1024 * 1024;
const OAUTH_SESSION_TTL_MS = 10 * 60 * 1_000;
const BING_BATCH_MAX_URLS = 500;
export const SUBMISSION_LEASE_MS = 60_000;

export class BingIntegrationError extends Error {
  constructor(
    public readonly code: IntegrationErrorCode,
    message: string,
    public readonly httpStatus = 400,
  ) {
    super(message);
    this.name = 'BingIntegrationError';
  }
}

export type BingCredentialBundle = {
  authMode: 'oauth' | 'api_token';
  accessToken?: string;
  refreshToken?: string;
  apiKey?: string;
  tokenType: 'Bearer' | 'ApiKey';
  scope: string[];
  expiresAt?: string;
};

export type BingConnectionRow = typeof bingProviderConnections.$inferSelect;

export function bingIntegrationV2Enabled(): boolean {
  return process.env.BING_INTEGRATION_V2_ENABLED === '1';
}

export function fixedError(code: IntegrationErrorCode): BingIntegrationError {
  const messages: Record<IntegrationErrorCode, string> = {
    bing_integration_disabled: 'Bing Webmaster integration is not enabled.',
    bing_quota_exceeded: 'The Bing URL submission quota is not available for this batch.',
    binding_plan_stale: 'The integration plan is stale.',
    credential_invalid: 'The provider credential is invalid.',
    grant_binding_mismatch: 'The selected grant does not match this site binding.',
    grant_reconnect_required: 'The provider grant must be reconnected.',
    grant_selection_required: 'Select a provider grant before continuing.',
    integration_admin_required: 'An integration administrator must complete this action.',
    indexnow_disabled: 'IndexNow submissions are not enabled.',
    indexnow_host_mismatch: 'Every URL must belong to the configured site host.',
    indexnow_key_invalid: 'The IndexNow key file could not be verified for this site.',
    legacy_adoption_requires_human:
      'A human administrator must confirm legacy credential ownership.',
    oauth_client_not_configured: 'The provider OAuth application is not configured.',
    oauth_state_invalid: 'The provider OAuth state is invalid or expired.',
    provider_binding_retired: 'The provider binding generation is retired.',
    provider_console_required: 'Complete credential revocation in the provider console.',
    provider_not_supported: 'This integration provider is not supported.',
    provider_request_failed: 'The provider request failed. Try again later.',
    site_binding_invalid: 'The selected provider site does not match this Arcops site.',
    stripe_account_unavailable: 'This Stripe account cannot be claimed.',
    yandex_integration_disabled: 'Yandex Webmaster integration is not enabled.',
    yandex_quota_exceeded: 'The Yandex recrawl daily quota is exhausted for this batch.',
  };
  return new BingIntegrationError(code, messages[code] ?? 'Integration request failed.');
}

function boundedString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function keyFingerprint(value: string): string {
  const stableKey = process.env.PROVIDER_FINGERPRINT_KEY?.trim();
  if (!stableKey)
    throw new BingIntegrationError(
      'credential_invalid',
      'Provider fingerprinting is not configured.',
      503,
    );
  return crypto.createHmac('sha256', stableKey).update(`bing:${value}`).digest('hex');
}

export function bingPropertyUid(siteUrl: string): string {
  return `bp_${keyFingerprint(`property:${siteUrl}`).slice(0, 32)}`;
}

export async function resolveBingPropertyUid(
  siteId: number,
  connectionUid: string,
  propertyUid: string,
): Promise<string | null> {
  if (!/^bp_[a-f0-9]{32}$/.test(propertyUid)) return null;
  const properties = await listBingSites(siteId, connectionUid);
  return (
    properties.find((property) => bingPropertyUid(property.siteUrl) === propertyUid)?.siteUrl ??
    null
  );
}

function encryptBundle(bundle: BingCredentialBundle): string {
  const ciphertext = encrypt(JSON.stringify(bundle));
  if (!ciphertext)
    throw new BingIntegrationError(
      'credential_invalid',
      'Provider credentials could not be encrypted.',
      500,
    );
  return ciphertext;
}

function decryptBundle(
  ciphertext: string | null,
  ciphertextKeyId?: string | null,
): BingCredentialBundle {
  const plaintext = decrypt(ciphertext, ciphertextKeyId);
  if (!plaintext) throw fixedError('credential_invalid');
  try {
    const parsed = JSON.parse(plaintext) as Partial<BingCredentialBundle>;
    if (parsed.authMode !== 'oauth' && parsed.authMode !== 'api_token')
      throw new Error('auth mode');
    if (parsed.authMode === 'api_token' && !boundedString(parsed.apiKey, 16_384))
      throw new Error('api key');
    if (
      parsed.authMode === 'oauth' &&
      (!boundedString(parsed.accessToken, 16_384) || !boundedString(parsed.refreshToken, 16_384))
    )
      throw new Error('oauth token');
    if (parsed.tokenType !== 'Bearer' && parsed.tokenType !== 'ApiKey')
      throw new Error('token type');
    if (
      !Array.isArray(parsed.scope) ||
      parsed.scope.length === 0 ||
      parsed.scope.length > 50 ||
      parsed.scope.some((s) => !boundedString(s, 200))
    )
      throw new Error('scope');
    if (
      parsed.expiresAt !== undefined &&
      (!boundedString(parsed.expiresAt, 100) || Number.isNaN(Date.parse(parsed.expiresAt)))
    )
      throw new Error('expiry');
    return parsed as BingCredentialBundle;
  } catch {
    throw fixedError('credential_invalid');
  }
}

const BING_OAUTH_APP_KEYS = {
  idKey: 'bing_client_id',
  secretKey: 'bing_client_secret',
  envId: 'BING_OAUTH_CID',
  envSecret: 'BING_OAUTH_SECRET',
} as const;

export async function getBingOAuthCredentials(): Promise<{
  clientId: string | null;
  clientSecret: string | null;
}> {
  return readPlatformOAuthAppCredentials(BING_OAUTH_APP_KEYS);
}

export async function saveBingOAuthCredentials(input: {
  clientId: string;
  clientSecret: string;
  actor: { userId?: number | null; email: string };
}): Promise<void> {
  await savePlatformOAuthAppCredentials({
    keys: BING_OAUTH_APP_KEYS,
    clientId: input.clientId,
    clientSecret: input.clientSecret,
    actor: input.actor,
    audit: { action: 'bing.oauth_credentials_set', targetId: 'bing' },
  });
}

export async function clearBingOAuthCredentials(input: {
  actor: { userId?: number | null; email: string };
}): Promise<void> {
  await clearPlatformOAuthAppCredentials({
    keys: BING_OAUTH_APP_KEYS,
    actor: input.actor,
    audit: { action: 'bing.oauth_credentials_cleared', targetId: 'bing' },
  });
}

export function buildBingOAuthAuthorizeUrl(input: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    scope: BING_SCOPE,
    state: input.state,
    code_challenge: input.codeChallenge,
    code_challenge_method: 'S256',
  });
  return `${BING_AUTHORIZE_URL}?${params.toString()}`;
}

export async function createBingOAuthSession(input: {
  orgId: string;
  userId: string;
  siteId: number | null;
  redirectUri: string;
}): Promise<{ state: string; codeVerifier: string; codeChallenge: string }> {
  const state = crypto.randomBytes(32).toString('base64url');
  const codeVerifier = crypto.randomBytes(48).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const encryptedCodeVerifier = encrypt(codeVerifier);
  if (!encryptedCodeVerifier) throw fixedError('oauth_state_invalid');
  await systemDb.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`bing-oauth:${input.orgId}`}))`);
    await tx.delete(bingOAuthSessions).where(lt(bingOAuthSessions.expiresAt, new Date()));
    await tx.insert(bingOAuthSessions).values({
      stateHash: hashBingOAuthState(state),
      orgId: input.orgId,
      userId: input.userId,
      siteId: input.siteId,
      encryptedCodeVerifier,
      ciphertextKeyId: currentCiphertextKeyId(),
      redirectUri: input.redirectUri,
      expiresAt: new Date(Date.now() + OAUTH_SESSION_TTL_MS),
    });
  });
  return { state, codeVerifier, codeChallenge };
}

export async function consumeBingOAuthSession(input: {
  rawState: unknown;
  cookieState: string | null;
  orgId: string;
  userId: string;
  redirectUri: string;
}): Promise<{ codeVerifier: string; siteId: number | null }> {
  if (
    typeof input.rawState !== 'string' ||
    !input.rawState ||
    input.rawState !== input.cookieState
  ) {
    throw fixedError('oauth_state_invalid');
  }
  const stateHash = hashBingOAuthState(input.rawState);
  return systemDb.transaction(async (tx) => {
    const [session] = await tx
      .select()
      .from(bingOAuthSessions)
      .where(
        and(
          eq(bingOAuthSessions.stateHash, stateHash),
          eq(bingOAuthSessions.orgId, input.orgId),
          eq(bingOAuthSessions.userId, input.userId),
          eq(bingOAuthSessions.redirectUri, input.redirectUri),
          isNull(bingOAuthSessions.consumedAt),
          gt(bingOAuthSessions.expiresAt, new Date()),
        ),
      )
      .for('update')
      .limit(1);
    if (!session) throw fixedError('oauth_state_invalid');
    const [consumed] = await tx
      .update(bingOAuthSessions)
      .set({ consumedAt: new Date() })
      .where(and(eq(bingOAuthSessions.stateHash, stateHash), isNull(bingOAuthSessions.consumedAt)))
      .returning({ stateHash: bingOAuthSessions.stateHash });
    if (!consumed) throw fixedError('oauth_state_invalid');
    const codeVerifier = decrypt(session.encryptedCodeVerifier, session.ciphertextKeyId);
    if (!codeVerifier) throw fixedError('oauth_state_invalid');
    return { codeVerifier, siteId: session.siteId };
  });
}

async function readBoundedResponseText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    // Synthetic test Responses may not expose a stream. Real fetch responses
    // always do; retain the same cap for the fallback path.
    const text = await response.text();
    if (text.length > MAX_PROVIDER_RESPONSE_BYTES) throw fixedError('provider_request_failed');
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > MAX_PROVIDER_RESPONSE_BYTES) {
          await reader.cancel();
          throw fixedError('provider_request_failed');
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
}

async function readJson(response: Response): Promise<any> {
  const text = await readBoundedResponseText(response);
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    throw fixedError('provider_request_failed');
  }
}

export async function drainProviderResponse(response: Response): Promise<void> {
  await readBoundedResponseText(response);
}

async function exchangeToken(body: URLSearchParams): Promise<any> {
  const { clientId, clientSecret } = await getBingOAuthCredentials();
  if (!clientId || !clientSecret)
    throw new BingIntegrationError(
      'oauth_client_not_configured',
      'The provider OAuth application is not configured.',
      503,
    );
  let response: Response;
  try {
    response = await fetch(BING_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams([
        ...body.entries(),
        ['client_id', clientId],
        ['client_secret', clientSecret],
      ]).toString(),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    throw fixedError('provider_request_failed');
  }
  const json = await readJson(response);
  if (!response.ok || !boundedString(json?.access_token, 16_384))
    throw new BingIntegrationError(
      'grant_reconnect_required',
      'The Bing authorization must be completed again.',
      409,
    );
  if (json.refresh_token !== undefined && !boundedString(json.refresh_token, 16_384))
    throw fixedError('provider_request_failed');
  const expiresIn = json.expires_in;
  if (
    expiresIn !== undefined &&
    (!Number.isSafeInteger(expiresIn) || expiresIn <= 0 || expiresIn > 31_536_000)
  )
    throw fixedError('provider_request_failed');
  return {
    accessToken: json.access_token,
    ...(json.refresh_token ? { refreshToken: json.refresh_token } : {}),
    tokenType: 'Bearer' as const,
    scope: [BING_SCOPE],
    ...(expiresIn ? { expiresAt: new Date(Date.now() + expiresIn * 1_000).toISOString() } : {}),
  } satisfies Omit<BingCredentialBundle, 'authMode'>;
}

export async function exchangeBingOAuthCode(input: {
  code: string;
  redirectUri: string;
  codeVerifier: string;
}): Promise<BingCredentialBundle> {
  if (!boundedString(input.code, 16_384)) throw fixedError('oauth_state_invalid');
  if (!boundedString(input.codeVerifier, 256)) throw fixedError('oauth_state_invalid');
  const token = await exchangeToken(
    new URLSearchParams({
      grant_type: 'authorization_code',
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
    }),
  );
  if (!token.refreshToken) throw fixedError('provider_request_failed');
  return { authMode: 'oauth', ...token };
}

async function refreshBingOAuthToken(refreshToken: string): Promise<BingCredentialBundle> {
  const token = await exchangeToken(
    new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
  );
  return { authMode: 'oauth', ...token, refreshToken: token.refreshToken ?? refreshToken };
}

export async function getBingConnection(
  orgId: string,
  connectionUid: string,
): Promise<BingConnectionRow | null> {
  const [row] = await systemDb
    .select()
    .from(bingProviderConnections)
    .where(
      and(
        eq(bingProviderConnections.orgId, orgId),
        eq(bingProviderConnections.connectionUid, connectionUid),
      ),
    );
  return row ?? null;
}

export async function listBingConnections(orgId: string) {
  const rows = await systemDb
    .select()
    .from(bingProviderConnections)
    .where(eq(bingProviderConnections.orgId, orgId));
  return rows.map((row) => ({
    connection_uid: row.connectionUid,
    provider: 'bing_webmaster',
    auth_mode: row.authMode,
    status: row.status,
    scopes: row.scopesJson,
    external_account: row.externalAccountJson ? { connected: true } : null,
    authorization_version: row.authorizationVersion,
    credential_version: row.credentialVersion,
    health: {
      status: row.lastHealthStatus ?? 'unknown',
      checked_at: row.lastHealthCheckAt,
      error: row.lastHealthError,
    },
    connected_at: row.connectedAt,
    disconnected_at: row.disconnectedAt,
  }));
}

async function autoBindMatchingOrgSites(
  tx: Parameters<Parameters<typeof systemDb.transaction>[0]>[0],
  input: {
    orgId: string;
    connectionId: number;
    providerSites: unknown;
    actor: { userId?: number | null; email: string };
  },
): Promise<void> {
  const verifiedSites = normalizeVerifiedBingSites(input.providerSites);
  if (verifiedSites.length === 0) return;
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext('bing_auto_bind:' || ${input.orgId}))`,
  );
  const orgSites = await tx
    .select({ id: sites.id, domain: sites.domain })
    .from(sites)
    .where(and(eq(sites.orgId, input.orgId), isNull(sites.archivedAt)))
    .for('update');
  for (const site of orgSites) {
    const matched = verifiedSites.find((entry) =>
      bingSiteMatchesDomain(entry.siteUrl, site.domain),
    );
    if (!matched) continue;
    const [existing] = await tx
      .select({
        id: bingSiteBindings.id,
        status: bingSiteBindings.status,
        connectionId: bingSiteBindings.connectionId,
      })
      .from(bingSiteBindings)
      .where(and(eq(bingSiteBindings.siteId, site.id), eq(bingSiteBindings.orgId, input.orgId)))
      .for('update')
      .limit(1);
    if (existing?.status === 'active') {
      const [boundConn] = await tx
        .select({
          status: bingProviderConnections.status,
          lastHealthStatus: bingProviderConnections.lastHealthStatus,
        })
        .from(bingProviderConnections)
        .where(
          and(
            eq(bingProviderConnections.id, existing.connectionId),
            eq(bingProviderConnections.orgId, input.orgId),
          ),
        )
        .limit(1);
      const grantKnownFailed =
        !boundConn ||
        boundConn.status !== 'active' ||
        boundConn.lastHealthStatus === 'error' ||
        boundConn.lastHealthStatus === 'failed';
      if (!grantKnownFailed) continue;
    }
    if (existing) {
      await tx
        .update(bingSubmissions)
        .set({ status: 'retired', completedAt: new Date(), claimedAt: null })
        .where(
          and(
            eq(bingSubmissions.orgId, input.orgId),
            eq(bingSubmissions.bindingId, existing.id),
            inArray(bingSubmissions.status, ['pending', 'dispatching']),
          ),
        );
    }
    const binding = existing
      ? (
          await tx
            .update(bingSiteBindings)
            .set({
              connectionId: input.connectionId,
              bingSiteUrl: matched.siteUrl,
              bindingVersion: sql`${bingSiteBindings.bindingVersion} + 1`,
              status: 'active',
              lastHealthStatus: 'unknown',
              lastHealthError: null,
              updatedAt: new Date(),
            })
            .where(eq(bingSiteBindings.id, existing.id))
            .returning({ bindingUid: bingSiteBindings.bindingUid })
        )[0]
      : (
          await tx
            .insert(bingSiteBindings)
            .values({
              bindingUid: `bing_bind_${crypto.randomUUID().replaceAll('-', '')}`,
              orgId: input.orgId,
              siteId: site.id,
              connectionId: input.connectionId,
              bingSiteUrl: matched.siteUrl,
              status: 'active',
              lastHealthStatus: 'unknown',
            })
            .returning({ bindingUid: bingSiteBindings.bindingUid })
        )[0];
    if (binding) {
      await insertTransactionalCredentialAudit(tx, {
        auditScope: 'tenant',
        orgId: input.orgId,
        actor: input.actor,
        action: 'bing.site_binding_saved',
        targetType: 'bing_site_binding',
        targetId: binding.bindingUid,
        siteId: site.id,
      });
    }
  }
}

export async function saveBingApiToken(input: {
  orgId: string;
  apiKey: string;
  createdByUserId?: string | null;
  actor: { userId?: number | null; email: string };
}): Promise<BingConnectionRow> {
  if (!boundedString(input.apiKey.trim(), 16_384)) throw fixedError('credential_invalid');
  const bundle: BingCredentialBundle = {
    authMode: 'api_token',
    apiKey: input.apiKey.trim(),
    tokenType: 'ApiKey',
    scope: [BING_SCOPE],
  };
  const providerSites = await bingRequest(bundle, 'GetUserSites');
  const connectionUid = `bing_${crypto.randomUUID().replaceAll('-', '')}`;
  return systemDb.transaction(async (tx) => {
    const [row] = await tx
      .insert(bingProviderConnections)
      .values({
        connectionUid,
        orgId: input.orgId,
        authMode: 'api_token',
        encryptedCredentials: encryptBundle({
          authMode: 'api_token',
          apiKey: input.apiKey.trim(),
          tokenType: 'ApiKey',
          scope: [BING_SCOPE],
        }),
        ciphertextKeyId: currentCiphertextKeyId(),
        scopesJson: [BING_SCOPE],
        // Bing Webmaster exposes no stable account identifier for either API
        // keys or OAuth grants. Do not mislabel a rotatable credential as an
        // account fingerprint; duplicate-account detection is intentionally
        // unavailable for this provider-specific capability.
        providerAccountFingerprint: null,
        externalAccountJson: {
          siteCount: Array.isArray(providerSites) ? providerSites.length : undefined,
        },
        status: 'active',
        lastHealthStatus: 'ok',
        lastHealthCheckAt: new Date(),
        createdByUserId: input.createdByUserId ?? null,
      })
      .returning();
    if (!row) throw fixedError('credential_invalid');
    await insertTransactionalCredentialAudit(tx, {
      auditScope: 'tenant',
      orgId: input.orgId,
      actor: input.actor,
      action: 'bing.connection_created',
      targetType: 'bing_provider_connection',
      targetId: row.connectionUid,
    });
    await autoBindMatchingOrgSites(tx, {
      orgId: input.orgId,
      connectionId: row.id,
      providerSites,
      actor: input.actor,
    });
    return row;
  });
}

export async function saveBingOAuthConnection(input: {
  orgId: string;
  bundle: BingCredentialBundle;
  createdByUserId?: string | null;
  actor: { userId?: number | null; email: string };
}): Promise<BingConnectionRow> {
  if (input.bundle.authMode !== 'oauth' || !input.bundle.refreshToken)
    throw fixedError('credential_invalid');
  const providerSites = await bingRequest(input.bundle, 'GetUserSites');
  const connectionUid = `bing_${crypto.randomUUID().replaceAll('-', '')}`;
  return systemDb.transaction(async (tx) => {
    const [row] = await tx
      .insert(bingProviderConnections)
      .values({
        connectionUid,
        orgId: input.orgId,
        authMode: 'oauth',
        encryptedCredentials: encryptBundle(input.bundle),
        ciphertextKeyId: currentCiphertextKeyId(),
        scopesJson: input.bundle.scope,
        // See API-key mode above: the OAuth refresh token is a credential, not a
        // stable Bing account identity, and may rotate on refresh/reconnect.
        providerAccountFingerprint: null,
        externalAccountJson: {
          siteCount: Array.isArray(providerSites) ? providerSites.length : undefined,
        },
        status: 'active',
        lastHealthStatus: 'ok',
        lastHealthCheckAt: new Date(),
        createdByUserId: input.createdByUserId ?? null,
      })
      .returning();
    if (!row) throw fixedError('credential_invalid');
    await insertTransactionalCredentialAudit(tx, {
      auditScope: 'tenant',
      orgId: input.orgId,
      actor: input.actor,
      action: 'bing.connection_created',
      targetType: 'bing_provider_connection',
      targetId: row.connectionUid,
    });
    await autoBindMatchingOrgSites(tx, {
      orgId: input.orgId,
      connectionId: row.id,
      providerSites,
      actor: input.actor,
    });
    return row;
  });
}

async function connectionAccess(row: BingConnectionRow): Promise<{
  row: BingConnectionRow;
  bundle: BingCredentialBundle;
  accessToken: string;
  authorizationVersion: number;
}> {
  if (row.status !== 'active' || !row.encryptedCredentials)
    throw fixedError('grant_reconnect_required');
  let bundle = decryptBundle(row.encryptedCredentials, row.ciphertextKeyId);
  if (bundle.authMode === 'api_token')
    return {
      row,
      bundle,
      accessToken: bundle.apiKey!,
      authorizationVersion: row.authorizationVersion,
    };
  if (
    bundle.expiresAt &&
    Date.parse(bundle.expiresAt) > Date.now() + 60_000 &&
    bundle.accessToken
  ) {
    return {
      row,
      bundle,
      accessToken: bundle.accessToken,
      authorizationVersion: row.authorizationVersion,
    };
  }
  const refreshed = await refreshBingOAuthToken(bundle.refreshToken!);
  const encryptedCredentials = encryptBundle(refreshed);
  const [updated] = await systemDb.transaction(async (tx) => {
    const [changed] = await tx
      .update(bingProviderConnections)
      .set({
        encryptedCredentials,
        ciphertextKeyId: currentCiphertextKeyId(),
        credentialVersion: sql`${bingProviderConnections.credentialVersion} + 1`,
        updatedAt: new Date(),
        lastHealthStatus: 'unknown',
        lastHealthError: null,
      })
      .where(
        and(
          eq(bingProviderConnections.id, row.id),
          eq(bingProviderConnections.credentialVersion, row.credentialVersion),
          eq(bingProviderConnections.authorizationVersion, row.authorizationVersion),
          eq(bingProviderConnections.status, 'active'),
        ),
      )
      .returning();
    if (changed) {
      await insertTransactionalCredentialAudit(tx, {
        auditScope: 'tenant',
        orgId: row.orgId,
        actor: { userId: null, email: 'system:bing-token-refresh' },
        action: 'bing.connection_token_refreshed',
        targetType: 'bing_provider_connection',
        targetId: row.connectionUid,
      });
    }
    if (changed) return [changed];
    const [current] = await tx
      .select()
      .from(bingProviderConnections)
      .where(eq(bingProviderConnections.id, row.id))
      .for('update')
      .limit(1);
    if (
      !current ||
      current.status !== 'active' ||
      current.authorizationVersion !== row.authorizationVersion
    ) {
      throw fixedError('provider_binding_retired');
    }
    return [current];
  });
  if (updated.credentialVersion !== row.credentialVersion) {
    const currentBundle = decryptBundle(updated.encryptedCredentials, updated.ciphertextKeyId);
    return {
      row: updated,
      bundle: currentBundle,
      accessToken: currentBundle.accessToken ?? currentBundle.apiKey!,
      authorizationVersion: updated.authorizationVersion,
    };
  }
  bundle = refreshed;
  return {
    row: updated,
    bundle,
    accessToken: bundle.accessToken!,
    authorizationVersion: updated.authorizationVersion,
  };
}

export type BingRuntimeRoute = {
  siteId: number;
  orgId: string;
  bindingId: number;
  bindingUid: string;
  bindingVersion: number;
  bingSiteUrl: string;
  connectionId: number;
  connectionUid: string;
  credentialVersion: number;
  authorizationVersion: number;
  authMode: 'oauth' | 'api_token';
  accessToken: string;
};

export async function resolveBingRuntimeRoute(siteId: number): Promise<BingRuntimeRoute | null> {
  if (!bingIntegrationV2Enabled()) return null;
  const [row] = await systemDb
    .select({
      siteId: sites.id,
      orgId: sites.orgId,
      bindingId: bingSiteBindings.id,
      bindingUid: bingSiteBindings.bindingUid,
      bindingVersion: bingSiteBindings.bindingVersion,
      bingSiteUrl: bingSiteBindings.bingSiteUrl,
      connectionId: bingProviderConnections.id,
      connectionUid: bingProviderConnections.connectionUid,
      connection: bingProviderConnections,
    })
    .from(sites)
    .innerJoin(
      bingSiteBindings,
      and(
        eq(bingSiteBindings.siteId, sites.id),
        eq(bingSiteBindings.orgId, sites.orgId),
        eq(bingSiteBindings.status, 'active'),
      ),
    )
    .innerJoin(
      bingProviderConnections,
      and(
        eq(bingProviderConnections.id, bingSiteBindings.connectionId),
        eq(bingProviderConnections.orgId, sites.orgId),
        eq(bingProviderConnections.status, 'active'),
      ),
    )
    .where(eq(sites.id, siteId));
  if (!row) return null;
  const access = await connectionAccess(row.connection);
  return {
    siteId: row.siteId,
    orgId: row.orgId,
    bindingId: row.bindingId,
    bindingUid: row.bindingUid,
    bindingVersion: row.bindingVersion,
    bingSiteUrl: row.bingSiteUrl,
    connectionId: row.connectionId,
    connectionUid: row.connectionUid,
    credentialVersion: access.row.credentialVersion,
    authorizationVersion: access.authorizationVersion,
    authMode: access.bundle.authMode,
    accessToken: access.accessToken,
  };
}

export async function getBingManagementConnection(
  siteId: number,
  connectionUid?: string,
): Promise<{ site: { id: number; orgId: string; domain: string }; row: BingConnectionRow } | null> {
  const [site] = await systemDb
    .select({ id: sites.id, orgId: sites.orgId, domain: sites.domain })
    .from(sites)
    .where(eq(sites.id, siteId));
  if (!site) return null;
  if (connectionUid) {
    const [selected] = await systemDb
      .select()
      .from(bingProviderConnections)
      .where(
        and(
          eq(bingProviderConnections.orgId, site.orgId),
          eq(bingProviderConnections.connectionUid, connectionUid),
          eq(bingProviderConnections.status, 'active'),
        ),
      )
      .limit(1);
    return selected ? { site, row: selected } : null;
  }
  const [bound] = await systemDb
    .select({ row: bingProviderConnections })
    .from(bingSiteBindings)
    .innerJoin(
      bingProviderConnections,
      and(
        eq(bingProviderConnections.id, bingSiteBindings.connectionId),
        eq(bingProviderConnections.orgId, site.orgId),
      ),
    )
    .where(
      and(
        eq(bingSiteBindings.siteId, siteId),
        eq(bingSiteBindings.orgId, site.orgId),
        eq(bingSiteBindings.status, 'active'),
        eq(bingProviderConnections.status, 'active'),
      ),
    );
  if (bound) return { site, row: bound.row };
  const rows = await systemDb
    .select()
    .from(bingProviderConnections)
    .where(
      and(
        eq(bingProviderConnections.orgId, site.orgId),
        eq(bingProviderConnections.status, 'active'),
      ),
    )
    .limit(2);
  // Multiple workspace grants are valid. Management reads must never pick an
  // arbitrary account; the site must first bind one explicitly.
  return rows.length === 1 ? { site, row: rows[0] } : null;
}

function providerAuth(bundle: BingCredentialBundle): {
  headers: Record<string, string>;
  apiKey?: string;
} {
  if (bundle.authMode === 'api_token')
    return { headers: { Accept: 'application/json' }, apiKey: bundle.apiKey };
  return { headers: { Accept: 'application/json', Authorization: `Bearer ${bundle.accessToken}` } };
}

async function bingRequest(
  bundle: BingCredentialBundle,
  methodName: string,
  options: { method?: 'GET' | 'POST'; body?: unknown; query?: Record<string, string> } = {},
): Promise<any> {
  const auth = providerAuth(bundle);
  const url = new URL(`${BING_API_BASE}/${methodName}`);
  if (auth.apiKey) url.searchParams.set('apikey', auth.apiKey);
  for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, value);
  try {
    const response = await fetch(url, {
      method: options.method ?? 'GET',
      headers: { ...auth.headers, ...(options.body ? { 'Content-Type': 'application/json' } : {}) },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const json = await readJson(response);
    if (!response.ok) {
      const errorCode = json?.ErrorCode ?? json?.errorCode ?? json?.d?.ErrorCode;
      const message = json?.Message ?? json?.message ?? json?.d?.Message;
      const credentialRejected =
        response.status === 401 ||
        response.status === 403 ||
        String(errorCode) === '18' ||
        (typeof message === 'string' && /invalid\s*token/i.test(message));
      if (credentialRejected) {
        throw fixedError(
          bundle.authMode === 'api_token' ? 'credential_invalid' : 'grant_reconnect_required',
        );
      }
      throw fixedError('provider_request_failed');
    }
    return json?.d ?? json;
  } catch (error) {
    if (error instanceof BingIntegrationError) throw error;
    throw fixedError('provider_request_failed');
  }
}

function normalizeBingSiteUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2_048) return null;
  try {
    const url = new URL(value);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.port ||
      (url.pathname !== '/' && url.pathname !== '')
    )
      return null;
    return `${url.protocol}//${url.hostname.toLowerCase()}`;
  } catch {
    return null;
  }
}

export function normalizeHost(value: string): string | null {
  const normalized = normalizeBingSiteUrl(value) ?? normalizeBingSiteUrl(`https://${value}`);
  return normalized ? new URL(normalized).hostname : null;
}

export function bingSiteMatchesDomain(bingSiteUrl: unknown, siteDomain: unknown): boolean {
  if (typeof siteDomain !== 'string') return false;
  const providerHost = typeof bingSiteUrl === 'string' ? normalizeHost(bingSiteUrl) : null;
  const siteHost = normalizeHost(siteDomain);
  return Boolean(providerHost && siteHost && providerHost === siteHost);
}

export function normalizeVerifiedBingSites(
  data: unknown,
): Array<{ siteUrl: string; host: string }> {
  const entries = Array.isArray(data) ? data : [];
  return entries
    .map((entry) => {
      const verified = entry?.IsVerified ?? entry?.isVerified;
      if (verified !== true) return null;
      const siteUrl = normalizeBingSiteUrl(entry?.Url ?? entry?.SiteUrl ?? entry?.siteUrl);
      return siteUrl ? { siteUrl, host: new URL(siteUrl).hostname } : null;
    })
    .filter((entry): entry is { siteUrl: string; host: string } => Boolean(entry));
}

export function bingQuotaAllows(
  urlCount: number,
  quota: { dailyQuota: number | null; monthlyQuota: number | null },
): boolean {
  return (
    Number.isSafeInteger(urlCount) &&
    urlCount > 0 &&
    (quota.dailyQuota == null || urlCount <= quota.dailyQuota) &&
    (quota.monthlyQuota == null || urlCount <= quota.monthlyQuota)
  );
}

function parseBingQuota(data: any): { dailyQuota: number | null; monthlyQuota: number | null } {
  const numberOrNull = (value: unknown) => {
    const parsed =
      typeof value === 'number'
        ? value
        : typeof value === 'string' && /^\d+$/.test(value)
          ? Number(value)
          : NaN;
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  };
  return {
    dailyQuota: numberOrNull(data?.DailyQuota ?? data?.dailyQuota),
    monthlyQuota: numberOrNull(data?.MonthlyQuota ?? data?.monthlyQuota),
  };
}

async function getBingQuotaForBundle(
  bundle: BingCredentialBundle,
  bingSiteUrl: string,
): Promise<{ dailyQuota: number | null; monthlyQuota: number | null }> {
  return parseBingQuota(
    await bingRequest(bundle, 'GetUrlSubmissionQuota', { query: { siteUrl: bingSiteUrl } }),
  );
}

export async function listBingSites(
  siteId: number,
  connectionUid?: string,
): Promise<Array<{ siteUrl: string; host: string }>> {
  const managed = await getBingManagementConnection(siteId, connectionUid);
  if (!managed) throw fixedError('grant_selection_required');
  const access = await connectionAccess(managed.row);
  const data = await bingRequest(access.bundle, 'GetUserSites');
  return normalizeVerifiedBingSites(data);
}

export async function bindBingSite(input: {
  siteId: number;
  orgId: string;
  connectionUid: string;
  bingSiteUrl: string;
  actor: { userId?: number | null; email: string };
}): Promise<void> {
  const normalized = normalizeBingSiteUrl(input.bingSiteUrl);
  if (!normalized) throw fixedError('site_binding_invalid');
  const [site] = await systemDb
    .select({ id: sites.id, domain: sites.domain })
    .from(sites)
    .where(and(eq(sites.id, input.siteId), eq(sites.orgId, input.orgId)));
  if (!site || !bingSiteMatchesDomain(normalized, site.domain))
    throw fixedError('site_binding_invalid');
  const connection = await getBingConnection(input.orgId, input.connectionUid);
  if (!connection || connection.status !== 'active') throw fixedError('grant_binding_mismatch');
  const selectedAccess = await connectionAccess(connection);
  const selectedData = await bingRequest(selectedAccess.bundle, 'GetUserSites');
  const available = normalizeVerifiedBingSites(selectedData);
  if (!available.some((entry) => entry.siteUrl === normalized))
    throw fixedError('site_binding_invalid');
  await systemDb.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext('bing_auto_bind:' || ${input.orgId}))`,
    );
    const [existing] = await tx
      .select({ id: bingSiteBindings.id, bindingVersion: bingSiteBindings.bindingVersion })
      .from(bingSiteBindings)
      .where(
        and(eq(bingSiteBindings.siteId, input.siteId), eq(bingSiteBindings.orgId, input.orgId)),
      )
      .for('update')
      .limit(1);
    if (existing) {
      await tx
        .update(bingSubmissions)
        .set({ status: 'retired', completedAt: new Date(), claimedAt: null })
        .where(
          and(
            eq(bingSubmissions.orgId, input.orgId),
            eq(bingSubmissions.bindingId, existing.id),
            inArray(bingSubmissions.status, ['pending', 'dispatching']),
          ),
        );
    }
    const binding = existing
      ? (
          await tx
            .update(bingSiteBindings)
            .set({
              connectionId: connection.id,
              bingSiteUrl: normalized,
              bindingVersion: sql`${bingSiteBindings.bindingVersion} + 1`,
              status: 'active',
              lastHealthStatus: 'unknown',
              lastHealthError: null,
              updatedAt: new Date(),
            })
            .where(eq(bingSiteBindings.id, existing.id))
            .returning({ bindingUid: bingSiteBindings.bindingUid })
        )[0]
      : (
          await tx
            .insert(bingSiteBindings)
            .values({
              bindingUid: `bing_bind_${crypto.randomUUID().replaceAll('-', '')}`,
              orgId: input.orgId,
              siteId: input.siteId,
              connectionId: connection.id,
              bingSiteUrl: normalized,
              status: 'active',
              lastHealthStatus: 'unknown',
            })
            .returning({ bindingUid: bingSiteBindings.bindingUid })
        )[0];
    if (!binding) throw fixedError('site_binding_invalid');
    await insertTransactionalCredentialAudit(tx, {
      auditScope: 'tenant',
      orgId: input.orgId,
      actor: input.actor,
      action: 'bing.site_binding_saved',
      targetType: 'bing_site_binding',
      targetId: binding.bindingUid,
      siteId: input.siteId,
    });
  });
}

export async function disconnectBingConnection(input: {
  orgId: string;
  connectionUid: string;
  actor: { userId?: number | null; email: string };
}): Promise<boolean> {
  return systemDb.transaction(async (tx) => {
    const [connection] = await tx
      .select()
      .from(bingProviderConnections)
      .where(
        and(
          eq(bingProviderConnections.orgId, input.orgId),
          eq(bingProviderConnections.connectionUid, input.connectionUid),
        ),
      )
      .for('update')
      .limit(1);
    if (!connection) return false;
    await tx
      .update(bingProviderConnections)
      .set({
        status: 'disconnected',
        encryptedCredentials: null,
        ciphertextKeyId: null,
        authorizationVersion: sql`${bingProviderConnections.authorizationVersion} + 1`,
        credentialVersion: sql`${bingProviderConnections.credentialVersion} + 1`,
        disconnectedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(bingProviderConnections.id, connection.id));
    await tx
      .update(bingSiteBindings)
      .set({
        status: 'disabled',
        bindingVersion: sql`${bingSiteBindings.bindingVersion} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(bingSiteBindings.orgId, input.orgId),
          eq(bingSiteBindings.connectionId, connection.id),
        ),
      );
    await tx
      .update(bingSubmissions)
      .set({ status: 'retired', completedAt: new Date(), claimedAt: null })
      .where(
        and(
          eq(bingSubmissions.orgId, input.orgId),
          eq(bingSubmissions.connectionId, connection.id),
          inArray(bingSubmissions.status, ['pending', 'dispatching']),
        ),
      );
    await insertTransactionalCredentialAudit(tx, {
      auditScope: 'tenant',
      orgId: input.orgId,
      actor: input.actor,
      action: 'bing.connection_disconnected',
      targetType: 'bing_provider_connection',
      targetId: input.connectionUid,
      metadata: { provider_revoke: 'provider_console_required', auth_mode: connection.authMode },
    });
    return true;
  });
}

export type BingDateWindow = {
  fromDt: string;
  toDt: string;
};

export type BingSearchWindow = {
  current: BingDateWindow;
  previous: BingDateWindow;
};

export type BingTrafficRow = {
  date: string;
  clicks: number;
  impressions: number;
  ctr: number;
};

type BingDimensionSourceRow = {
  date: string;
  dimension: string;
  clicks: number;
  impressions: number;
  position: number;
};

export type BingInventoryRow = {
  dimension: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position: number | null;
};

export type BingCrawlRow = {
  date: string;
  indexedPages: number;
  crawledPages: number;
  crawlErrors: number;
};

export type BingCrawlIssueCode =
  | 'redirect_301'
  | 'redirect_302'
  | 'client_error'
  | 'server_error'
  | 'blocked_by_robots'
  | 'contains_malware'
  | 'important_url_blocked'
  | 'dns_error'
  | 'timeout'
  | 'unknown';

export type BingCrawlIssueRow = {
  url: string;
  httpCode: number | null;
  inLinks: number;
  issues: BingCrawlIssueCode[];
};

export type BingCrawlIssueCategory = {
  code: BingCrawlIssueCode;
  count: number;
};

export type BingProviderSection<T> = {
  status: 'ok' | 'unavailable';
  rows: T[];
  dataThrough: string | null;
};

export type BingPerformancePeriod = {
  from: string;
  to: string;
  previousFrom: string;
  previousTo: string;
};

export type BingSearchSnapshot = {
  performance: BingProviderSection<BingTrafficRow> & {
    previousRows: BingTrafficRow[];
    period?: BingPerformancePeriod;
  };
  queries: BingProviderSection<BingInventoryRow>;
  pages: BingProviderSection<BingInventoryRow>;
  crawl: BingProviderSection<BingCrawlRow> & { latest: BingCrawlRow | null };
  issues: {
    status: 'ok' | 'unavailable';
    rows: BingCrawlIssueRow[];
    totalUrls: number;
    categories: BingCrawlIssueCategory[];
    truncated: boolean;
    checkedAt: string;
  };
  localSyncAt: Date;
};

const BING_CRAWL_ISSUE_FLAGS: Array<{
  providerName: string;
  value: number;
  code: BingCrawlIssueCode;
  priority: number;
}> = [
  { providerName: 'ContainsMalware', value: 32, code: 'contains_malware', priority: 0 },
  { providerName: 'Code5xx', value: 8, code: 'server_error', priority: 1 },
  { providerName: 'DnsErrors', value: 128, code: 'dns_error', priority: 2 },
  { providerName: 'TimeOutErrors', value: 256, code: 'timeout', priority: 3 },
  {
    providerName: 'ImportantUrlBlockedByRobotsTxt',
    value: 64,
    code: 'important_url_blocked',
    priority: 4,
  },
  { providerName: 'Code4xx', value: 4, code: 'client_error', priority: 5 },
  { providerName: 'BlockedByRobotsTxt', value: 16, code: 'blocked_by_robots', priority: 6 },
  { providerName: 'Code301', value: 1, code: 'redirect_301', priority: 7 },
  { providerName: 'Code302', value: 2, code: 'redirect_302', priority: 8 },
];

const BING_CRAWL_ISSUE_PRIORITY = new Map([
  ...BING_CRAWL_ISSUE_FLAGS.map((issue) => [issue.code, issue.priority] as const),
  ['unknown', 9] as const,
]);

export function normalizeBingTrafficRows(data: unknown): BingTrafficRow[] {
  return bingProviderRows(data)
    .map((value): BingTrafficRow | null => {
      if (!value || typeof value !== 'object') return null;
      const row = value as Record<string, unknown>;
      const date = normalizeBingTrafficDate(row.Date ?? row.date);
      if (!date) return null;
      const clicks = nonNegativeNumber(row.Clicks ?? row.clicks);
      const impressions = nonNegativeNumber(row.Impressions ?? row.impressions);
      return {
        date,
        clicks,
        impressions,
        ctr: impressions > 0 ? clicks / impressions : 0,
      };
    })
    .filter((row): row is BingTrafficRow => row !== null)
    .sort((a, b) => a.date.localeCompare(b.date));
}

export function normalizeBingInventoryRows(data: unknown): BingDimensionSourceRow[] {
  return bingProviderRows(data)
    .map((value): BingDimensionSourceRow | null => {
      if (!value || typeof value !== 'object') return null;
      const row = value as Record<string, unknown>;
      const date = normalizeBingTrafficDate(row.Date ?? row.date);
      const dimension = boundedProviderLabel(row.Query ?? row.query);
      if (!date || !dimension) return null;
      return {
        date,
        dimension,
        clicks: nonNegativeNumber(row.Clicks ?? row.clicks),
        impressions: nonNegativeNumber(row.Impressions ?? row.impressions),
        position: nonNegativeNumber(row.AvgImpressionPosition ?? row.avgImpressionPosition),
      };
    })
    .filter((row): row is BingDimensionSourceRow => row !== null)
    .sort((a, b) => a.date.localeCompare(b.date));
}

export function summarizeBingInventoryRows(
  rows: BingDimensionSourceRow[],
  limit = 100,
): BingInventoryRow[] {
  const totals = new Map<
    string,
    {
      clicks: number;
      impressions: number;
      weightedPosition: number;
      positionWeight: number;
    }
  >();
  for (const row of rows) {
    const current = totals.get(row.dimension) ?? {
      clicks: 0,
      impressions: 0,
      weightedPosition: 0,
      positionWeight: 0,
    };
    current.clicks += row.clicks;
    current.impressions += row.impressions;
    if (row.position > 0 && row.impressions > 0) {
      current.weightedPosition += row.position * row.impressions;
      current.positionWeight += row.impressions;
    }
    totals.set(row.dimension, current);
  }
  return [...totals.entries()]
    .map(([dimension, row]) => ({
      dimension,
      clicks: row.clicks,
      impressions: row.impressions,
      ctr: row.impressions > 0 ? row.clicks / row.impressions : 0,
      position: row.positionWeight > 0 ? row.weightedPosition / row.positionWeight : null,
    }))
    .sort(
      (a, b) =>
        b.clicks - a.clicks ||
        b.impressions - a.impressions ||
        a.dimension.localeCompare(b.dimension),
    )
    .slice(0, Math.max(0, limit));
}

export function normalizeBingCrawlRows(data: unknown): BingCrawlRow[] {
  return bingProviderRows(data)
    .map((value): BingCrawlRow | null => {
      if (!value || typeof value !== 'object') return null;
      const row = value as Record<string, unknown>;
      const date = normalizeBingTrafficDate(row.Date ?? row.date);
      if (!date) return null;
      return {
        date,
        indexedPages: nonNegativeNumber(row.InIndex ?? row.inIndex),
        crawledPages: nonNegativeNumber(row.CrawledPages ?? row.crawledPages),
        crawlErrors: nonNegativeNumber(row.CrawlErrors ?? row.crawlErrors),
      };
    })
    .filter((row): row is BingCrawlRow => row !== null)
    .sort((a, b) => a.date.localeCompare(b.date));
}

export function normalizeBingCrawlIssues(data: unknown): BingCrawlIssueRow[] {
  return bingProviderRows(data)
    .map((value): BingCrawlIssueRow | null => {
      if (!value || typeof value !== 'object') return null;
      const row = value as Record<string, unknown>;
      const url = boundedProviderLabel(row.Url ?? row.url);
      const issues = normalizeBingCrawlIssueCodes(row.Issues ?? row.issues);
      if (!url || issues.length === 0) return null;
      const httpCodeValue = nonNegativeNumber(row.HttpCode ?? row.httpCode);
      return {
        url,
        httpCode: httpCodeValue > 0 ? Math.trunc(httpCodeValue) : null,
        inLinks: Math.trunc(nonNegativeNumber(row.InLinks ?? row.inLinks)),
        issues,
      };
    })
    .filter((row): row is BingCrawlIssueRow => row !== null)
    .sort(
      (a, b) =>
        crawlIssuePriority(a) - crawlIssuePriority(b) ||
        b.inLinks - a.inLinks ||
        a.url.localeCompare(b.url),
    );
}

export function summarizeBingCrawlIssues(
  rows: BingCrawlIssueRow[],
  limit = 100,
): {
  rows: BingCrawlIssueRow[];
  totalUrls: number;
  categories: BingCrawlIssueCategory[];
  truncated: boolean;
} {
  const unique = new Map<string, BingCrawlIssueRow>();
  for (const row of rows) {
    const current = unique.get(row.url);
    if (!current) {
      unique.set(row.url, row);
      continue;
    }
    unique.set(row.url, {
      url: row.url,
      httpCode: current.httpCode ?? row.httpCode,
      inLinks: Math.max(current.inLinks, row.inLinks),
      issues: [...new Set([...current.issues, ...row.issues])].sort(
        (a, b) =>
          (BING_CRAWL_ISSUE_PRIORITY.get(a) ?? Number.MAX_SAFE_INTEGER) -
          (BING_CRAWL_ISSUE_PRIORITY.get(b) ?? Number.MAX_SAFE_INTEGER),
      ),
    });
  }
  const uniqueRows = [...unique.values()].sort(
    (a, b) =>
      crawlIssuePriority(a) - crawlIssuePriority(b) ||
      b.inLinks - a.inLinks ||
      a.url.localeCompare(b.url),
  );
  const counts = new Map<BingCrawlIssueCode, number>();
  for (const row of uniqueRows) {
    for (const code of row.issues) counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  const safeLimit = Math.max(0, limit);
  return {
    rows: uniqueRows.slice(0, safeLimit),
    totalUrls: uniqueRows.length,
    categories: [...counts.entries()]
      .map(([code, count]) => ({ code, count }))
      .sort(
        (a, b) =>
          (BING_CRAWL_ISSUE_PRIORITY.get(a.code) ?? Number.MAX_SAFE_INTEGER) -
            (BING_CRAWL_ISSUE_PRIORITY.get(b.code) ?? Number.MAX_SAFE_INTEGER) || b.count - a.count,
      ),
    truncated: uniqueRows.length > safeLimit,
  };
}

function normalizeBingCrawlIssueCodes(value: unknown): BingCrawlIssueCode[] {
  const numeric =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && /^\d+$/.test(value.trim())
        ? Number(value)
        : null;
  if (numeric != null && Number.isFinite(numeric) && numeric > 0) {
    const codes = BING_CRAWL_ISSUE_FLAGS.filter(
      (issue) => (Math.trunc(numeric) & issue.value) === issue.value,
    ).map((issue) => issue.code);
    const knownMask = BING_CRAWL_ISSUE_FLAGS.reduce((mask, issue) => mask | issue.value, 0);
    if ((Math.trunc(numeric) & ~knownMask) !== 0) codes.push('unknown');
    return codes;
  }
  if (typeof value !== 'string') return [];
  const names = new Set(value.split(/[|,\s]+/).filter(Boolean));
  const codes = BING_CRAWL_ISSUE_FLAGS.filter((issue) => names.has(issue.providerName)).map(
    (issue) => issue.code,
  );
  if (names.size > codes.length) codes.push('unknown');
  return codes;
}

function crawlIssuePriority(row: BingCrawlIssueRow): number {
  return Math.min(
    ...row.issues.map((code) => BING_CRAWL_ISSUE_PRIORITY.get(code) ?? Number.MAX_SAFE_INTEGER),
  );
}

function bingProviderRows(data: unknown): unknown[] {
  const payload = data as { d?: unknown; results?: unknown; value?: unknown } | null;
  if (Array.isArray(data)) return data;
  if (Array.isArray(payload?.d)) return payload.d;
  if (Array.isArray(payload?.results)) return payload.results;
  if (Array.isArray(payload?.value)) return payload.value;
  return [];
}

function boundedProviderLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim();
  return normalized && normalized.length <= 2_048 ? normalized : null;
}

function normalizeBingTrafficDate(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const dotNetMatch = /^\/Date\((\d+)(?:[+-]\d+)?\)\/$/.exec(value);
  const date = dotNetMatch ? new Date(Number(dotNetMatch[1])) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : utcDayKey(date);
}

function nonNegativeNumber(value: unknown): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : 0;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

export async function getBingSearchSnapshot(
  siteId: number,
  window: BingSearchWindow,
): Promise<BingSearchSnapshot> {
  const route = await resolveBingRuntimeRoute(siteId);
  if (!route) throw fixedError('grant_reconnect_required');
  const access = await getBingManagementConnection(siteId);
  if (!access) throw fixedError('grant_reconnect_required');
  const conn = await connectionAccess(access.row);
  const query = { siteUrl: route.bingSiteUrl };
  const [performanceResult, queriesResult, pagesResult, crawlResult, issuesResult] =
    await Promise.allSettled([
      bingRequest(conn.bundle, 'GetRankAndTrafficStats', { query }),
      bingRequest(conn.bundle, 'GetQueryStats', { query }),
      bingRequest(conn.bundle, 'GetPageStats', { query }),
      bingRequest(conn.bundle, 'GetCrawlStats', { query }),
      bingRequest(conn.bundle, 'GetCrawlIssues', { query }),
    ]);
  const results = [performanceResult, queriesResult, pagesResult, crawlResult, issuesResult];
  const credentialFailure = results.find(
    (result) =>
      result.status === 'rejected' &&
      result.reason instanceof BingIntegrationError &&
      (result.reason.code === 'credential_invalid' ||
        result.reason.code === 'grant_reconnect_required'),
  );
  if (credentialFailure?.status === 'rejected') throw credentialFailure.reason;
  if (results.every((result) => result.status === 'rejected')) {
    throw performanceResult.status === 'rejected'
      ? performanceResult.reason
      : fixedError('provider_request_failed');
  }

  const performanceRows =
    performanceResult.status === 'fulfilled'
      ? normalizeBingTrafficRows(performanceResult.value)
      : [];
  const queryRows =
    queriesResult.status === 'fulfilled' ? normalizeBingInventoryRows(queriesResult.value) : [];
  const pageRows =
    pagesResult.status === 'fulfilled' ? normalizeBingInventoryRows(pagesResult.value) : [];
  const crawlRows =
    crawlResult.status === 'fulfilled' ? normalizeBingCrawlRows(crawlResult.value) : [];
  const issueSummary = summarizeBingCrawlIssues(
    issuesResult.status === 'fulfilled' ? normalizeBingCrawlIssues(issuesResult.value) : [],
  );
  const localSyncAt = new Date();
  if (performanceResult.status === 'fulfilled') {
    await systemDb
      .update(bingSiteBindings)
      .set({
        lastSyncAt: localSyncAt,
        lastHealthCheckAt: localSyncAt,
        lastHealthStatus: 'ok',
        lastHealthError: null,
        updatedAt: localSyncAt,
      })
      .where(
        and(
          eq(bingSiteBindings.id, route.bindingId),
          eq(bingSiteBindings.bindingVersion, route.bindingVersion),
          eq(bingSiteBindings.status, 'active'),
        ),
      );
  }

  const currentPerformance = filterBingRows(performanceRows, window.current);
  const currentCrawl = filterBingRows(crawlRows, window.current);
  const currentQueries = filterBingRows(queryRows, window.current);
  const currentPages = filterBingRows(pageRows, window.current);
  const currentBounds = bingWindowCalendarBounds(window.current);
  const previousBounds = bingWindowCalendarBounds(window.previous);
  const period: BingPerformancePeriod | undefined =
    currentBounds && previousBounds
      ? {
          from: currentBounds.from,
          to: currentBounds.to,
          previousFrom: previousBounds.from,
          previousTo: previousBounds.to,
        }
      : undefined;
  return {
    performance: {
      status: performanceResult.status === 'fulfilled' ? 'ok' : 'unavailable',
      rows: currentPerformance,
      previousRows: filterBingRows(performanceRows, window.previous),
      ...(period ? { period } : {}),
      dataThrough: latestBingDate(performanceRows),
    },
    queries: {
      status: queriesResult.status === 'fulfilled' ? 'ok' : 'unavailable',
      rows: summarizeBingInventoryRows(currentQueries),
      dataThrough: latestBingDate(queryRows),
    },
    pages: {
      status: pagesResult.status === 'fulfilled' ? 'ok' : 'unavailable',
      rows: summarizeBingInventoryRows(currentPages),
      dataThrough: latestBingDate(pageRows),
    },
    crawl: {
      status: crawlResult.status === 'fulfilled' ? 'ok' : 'unavailable',
      rows: currentCrawl,
      latest:
        filterBingRows(crawlRows, {
          fromDt: '1970-01-01T00:00:00.000Z',
          toDt: window.current.toDt,
        }).at(-1) ?? null,
      dataThrough: latestBingDate(crawlRows),
    },
    issues: {
      status: issuesResult.status === 'fulfilled' ? 'ok' : 'unavailable',
      ...issueSummary,
      checkedAt: localSyncAt.toISOString(),
    },
    localSyncAt,
  };
}

const BING_DAY_MS = 86_400_000;
const BING_NOON_MS = 12 * 60 * 60 * 1_000;

/**
 * Derive the exact inclusive UTC YYYY-MM-DD bounds matched by `filterBingRows`
 * (`${date}T12:00:00Z` within `[fromDt, toDt]`).
 */
export function bingWindowCalendarBounds(
  window: BingDateWindow,
): { from: string; to: string } | null {
  const fromMs = Date.parse(window.fromDt);
  const toMs = Date.parse(window.toDt);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs) return null;
  const startDayIndex = Math.ceil((fromMs - BING_NOON_MS) / BING_DAY_MS);
  const endDayIndex = Math.floor((toMs - BING_NOON_MS) / BING_DAY_MS);
  if (endDayIndex < startDayIndex) return null;
  return {
    from: utcDayKey(new Date(startDayIndex * BING_DAY_MS)),
    to: utcDayKey(new Date(endDayIndex * BING_DAY_MS)),
  };
}

function filterBingRows<T extends { date: string }>(rows: T[], window: BingDateWindow): T[] {
  const from = Date.parse(window.fromDt);
  const to = Date.parse(window.toDt);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return [];
  return rows.filter((row) => {
    const timestamp = Date.parse(`${row.date}T12:00:00Z`);
    return Number.isFinite(timestamp) && timestamp >= from && timestamp <= to;
  });
}

function latestBingDate(rows: Array<{ date: string }>): string | null {
  return rows.at(-1)?.date ?? null;
}

export async function getBingSubmissionQuota(
  siteId: number,
): Promise<{ dailyQuota: number | null; monthlyQuota: number | null; checkedAt: Date }> {
  const route = await resolveBingRuntimeRoute(siteId);
  if (!route) throw fixedError('grant_reconnect_required');
  const access = await getBingManagementConnection(siteId);
  if (!access) throw fixedError('grant_reconnect_required');
  const conn = await connectionAccess(access.row);
  const data = await bingRequest(conn.bundle, 'GetUrlSubmissionQuota', {
    query: { siteUrl: route.bingSiteUrl },
  });
  return { ...parseBingQuota(data), checkedAt: new Date() };
}

type BingSubmissionClaim = {
  id: number;
  orgId: string;
  siteId: number;
  urls: string[];
  bingSiteUrl: string;
  connection: BingConnectionRow;
};

export type SubmissionAttemptResult =
  | { kind: 'accepted'; status?: number }
  | { kind: 'failed'; error: BingIntegrationError }
  | { kind: 'retired' }
  | { kind: 'busy' }
  | { kind: 'missing' };

async function claimBingSubmission(
  id: number,
): Promise<BingSubmissionClaim | SubmissionAttemptResult> {
  return systemDb.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`bing-submit:${id}`}))`);
    const [current] = await tx
      .select({
        submission: bingSubmissions,
        binding: bingSiteBindings,
        connection: bingProviderConnections,
      })
      .from(bingSubmissions)
      .innerJoin(
        bingSiteBindings,
        and(
          eq(bingSiteBindings.id, bingSubmissions.bindingId),
          eq(bingSiteBindings.orgId, bingSubmissions.orgId),
          eq(bingSiteBindings.siteId, bingSubmissions.siteId),
          eq(bingSiteBindings.connectionId, bingSubmissions.connectionId),
        ),
      )
      .innerJoin(
        bingProviderConnections,
        and(
          eq(bingProviderConnections.id, bingSubmissions.connectionId),
          eq(bingProviderConnections.orgId, bingSubmissions.orgId),
        ),
      )
      .where(eq(bingSubmissions.id, id))
      .for('update')
      .limit(1);
    if (!current) return { kind: 'missing' };
    const { submission, binding, connection } = current;
    const leaseExpired =
      submission.status === 'dispatching' &&
      (!submission.claimedAt || Date.now() - submission.claimedAt.getTime() >= SUBMISSION_LEASE_MS);
    if (
      submission.status === 'accepted' ||
      submission.status === 'failed' ||
      submission.status === 'rejected' ||
      submission.status === 'retired'
    ) {
      return { kind: 'missing' };
    }
    if (submission.status === 'dispatching' && !leaseExpired) return { kind: 'busy' };
    if (
      binding.status !== 'active' ||
      connection.status !== 'active' ||
      !connection.encryptedCredentials ||
      binding.bindingVersion !== submission.bindingVersion ||
      connection.authorizationVersion !== submission.authorizationVersion ||
      connection.credentialVersion !== submission.credentialVersion
    ) {
      await tx
        .update(bingSubmissions)
        .set({ status: 'retired', completedAt: new Date(), claimedAt: null })
        .where(eq(bingSubmissions.id, id));
      return { kind: 'retired' };
    }
    const now = new Date();
    const [claimed] = await tx
      .update(bingSubmissions)
      .set({
        status: 'dispatching',
        claimedAt: now,
        attemptCount: sql`${bingSubmissions.attemptCount} + 1`,
      })
      .where(
        and(
          eq(bingSubmissions.id, id),
          or(eq(bingSubmissions.status, 'pending'), eq(bingSubmissions.status, 'dispatching')),
        ),
      )
      .returning({ id: bingSubmissions.id });
    if (!claimed) return { kind: 'busy' };
    return {
      id,
      orgId: submission.orgId,
      siteId: submission.siteId,
      urls: submission.urlsJson,
      bingSiteUrl: binding.bingSiteUrl,
      connection,
    } satisfies BingSubmissionClaim;
  });
}

async function finalizeBingSubmission(
  id: number,
  status: 'accepted' | 'failed',
  responseStatus: number | null = null,
): Promise<boolean> {
  const [row] = await systemDb
    .update(bingSubmissions)
    .set({
      status,
      responseStatus,
      completedAt: new Date(),
      claimedAt: null,
    })
    .where(and(eq(bingSubmissions.id, id), eq(bingSubmissions.status, 'dispatching')))
    .returning({ id: bingSubmissions.id });
  return Boolean(row);
}

async function runBingSubmission(id: number): Promise<SubmissionAttemptResult> {
  const claim = await claimBingSubmission(id);
  if (!('id' in claim)) return claim;
  try {
    const access = await connectionAccess(claim.connection);
    if (access.row.credentialVersion !== claim.connection.credentialVersion) {
      const [rebased] = await systemDb
        .update(bingSubmissions)
        .set({ credentialVersion: access.row.credentialVersion })
        .where(
          and(
            eq(bingSubmissions.id, id),
            eq(bingSubmissions.status, 'dispatching'),
            eq(bingSubmissions.authorizationVersion, access.authorizationVersion),
          ),
        )
        .returning({ id: bingSubmissions.id });
      if (!rebased) return { kind: 'retired' };
    }
    const quota = await getBingQuotaForBundle(access.bundle, claim.bingSiteUrl);
    if (!bingQuotaAllows(claim.urls.length, quota)) throw fixedError('bing_quota_exceeded');
    await bingRequest(access.bundle, 'SubmitUrlBatch', {
      method: 'POST',
      body: { siteUrl: claim.bingSiteUrl, urlList: claim.urls },
    });
    if (!(await finalizeBingSubmission(id, 'accepted', 200))) return { kind: 'retired' };
    return { kind: 'accepted', status: 200 };
  } catch (error) {
    const integrationError =
      error instanceof BingIntegrationError ? error : fixedError('provider_request_failed');
    await finalizeBingSubmission(id, 'failed', integrationError.httpStatus);
    return { kind: 'failed', error: integrationError };
  }
}

export async function runPendingBingSubmissions(
  limit = 10,
): Promise<{ attempted: number; accepted: number; failed: number; retired: number }> {
  const staleAt = new Date(Date.now() - SUBMISSION_LEASE_MS);
  const rows = await systemDb
    .select({ id: bingSubmissions.id })
    .from(bingSubmissions)
    .where(
      or(
        eq(bingSubmissions.status, 'pending'),
        and(
          eq(bingSubmissions.status, 'dispatching'),
          or(isNull(bingSubmissions.claimedAt), lt(bingSubmissions.claimedAt, staleAt)),
        ),
      ),
    )
    .limit(Math.max(1, Math.min(limit, 100)));
  const result = { attempted: 0, accepted: 0, failed: 0, retired: 0 };
  for (const row of rows) {
    result.attempted += 1;
    const outcome = await runBingSubmission(row.id);
    if (outcome.kind === 'accepted') result.accepted += 1;
    else if (outcome.kind === 'failed') result.failed += 1;
    else if (outcome.kind === 'retired') result.retired += 1;
  }
  return result;
}

export async function submitBingUrls(input: {
  siteId: number;
  urls: string[];
  expectedAuthorizationVersion?: number;
  expectedBindingVersion?: number;
}): Promise<{
  accepted: true;
  urlCount: number;
  quota: { dailyQuota: number | null; monthlyQuota: number | null };
}> {
  if (!bingIntegrationV2Enabled()) throw fixedError('bing_integration_disabled');
  if (
    !Array.isArray(input.urls) ||
    input.urls.length < 1 ||
    input.urls.length > BING_BATCH_MAX_URLS
  )
    throw fixedError('bing_quota_exceeded');
  const route = await resolveBingRuntimeRoute(input.siteId);
  if (
    !route ||
    (input.expectedAuthorizationVersion != null &&
      route.authorizationVersion !== input.expectedAuthorizationVersion) ||
    (input.expectedBindingVersion != null && route.bindingVersion !== input.expectedBindingVersion)
  )
    throw fixedError('provider_binding_retired');
  const siteHost = normalizeHost(route.bingSiteUrl);
  if (!siteHost || input.urls.some((value) => !bingSiteMatchesDomain(value, siteHost)))
    throw fixedError('site_binding_invalid');
  const quota = await getBingSubmissionQuota(input.siteId);
  if (!bingQuotaAllows(input.urls.length, quota)) throw fixedError('bing_quota_exceeded');
  const postQuotaRoute = await resolveBingRuntimeRoute(input.siteId);
  if (
    !postQuotaRoute ||
    postQuotaRoute.authorizationVersion !== route.authorizationVersion ||
    postQuotaRoute.bindingVersion !== route.bindingVersion ||
    postQuotaRoute.credentialVersion !== route.credentialVersion
  ) {
    throw fixedError('provider_binding_retired');
  }
  const [submission] = await systemDb
    .insert(bingSubmissions)
    .values({
      orgId: route.orgId,
      siteId: route.siteId,
      bindingId: route.bindingId,
      connectionId: route.connectionId,
      authorizationVersion: route.authorizationVersion,
      credentialVersion: route.credentialVersion,
      bindingVersion: route.bindingVersion,
      urlsJson: input.urls,
      status: 'pending',
    })
    .returning({ id: bingSubmissions.id });
  if (!submission) throw fixedError('provider_request_failed');
  const result = await runBingSubmission(submission.id);
  if (result.kind === 'accepted')
    return {
      accepted: true,
      urlCount: input.urls.length,
      quota: { dailyQuota: quota.dailyQuota, monthlyQuota: quota.monthlyQuota },
    };
  if (result.kind === 'retired') throw fixedError('provider_binding_retired');
  if (result.kind === 'failed') throw result.error;
  throw fixedError('provider_request_failed');
}

// The IndexNow half loads lazily: indexnow.ts imports the shared queue
// mechanics from this module, so a static import would be a cycle.
async function indexNowModuleOrNull() {
  const module = await import('./indexnow');
  return module.indexNowEnabled() ? module : null;
}

export async function runPendingBingOperations(limit = 10): Promise<{
  bing: Awaited<ReturnType<typeof runPendingBingSubmissions>>;
  indexnow: Awaited<ReturnType<typeof import('./indexnow').runPendingIndexNowSubmissions>>;
}> {
  const bing = bingIntegrationV2Enabled()
    ? await runPendingBingSubmissions(limit)
    : { attempted: 0, accepted: 0, failed: 0, retired: 0 };
  const indexnowModule = await indexNowModuleOrNull();
  const indexnow = indexnowModule
    ? await indexnowModule.runPendingIndexNowSubmissions(limit)
    : { attempted: 0, accepted: 0, failed: 0, retired: 0 };
  return { bing, indexnow };
}

export async function getBingDoctor(siteId: number) {
  // Keep the readback contract aligned with the runtime route. When the
  // feature is disabled, no legacy binding may be presented as an active
  // managed route to the UI or agent surfaces.
  if (!bingIntegrationV2Enabled()) {
    return {
      provider: 'bing_webmaster',
      enabled: false,
      site_id: siteId,
      grant_uid: null,
      grant: { status: 'not_connected', auth_mode: null, authorization_version: null },
      binding: { status: 'unconfigured', configured: false, binding_version: null },
      effective_route: {
        status: 'unconfigured' as const,
        source: 'none' as const,
        configured: false,
      },
      health: { status: 'unknown' as const, checked_at: null, error: null },
      provider_freshness: 'unknown' as const,
      sync_freshness: 'missing' as const,
      coverage: 'unknown' as const,
      permission_lost: false,
      aggregate: 'blocked' as const,
    };
  }
  const [row] = await systemDb
    .select({
      binding: bingSiteBindings,
      connection: bingProviderConnections,
      site: { id: sites.id, orgId: sites.orgId, domain: sites.domain },
    })
    .from(sites)
    .leftJoin(
      bingSiteBindings,
      and(eq(bingSiteBindings.siteId, sites.id), eq(bingSiteBindings.orgId, sites.orgId)),
    )
    .leftJoin(
      bingProviderConnections,
      and(
        eq(bingProviderConnections.id, bingSiteBindings.connectionId),
        eq(bingProviderConnections.orgId, sites.orgId),
      ),
    )
    .where(eq(sites.id, siteId));
  if (!row?.site) return null;
  const binding = row.binding;
  const connection = row.connection;
  const syncFresh = binding?.lastSyncAt
    ? Date.now() - binding.lastSyncAt.getTime() < 26 * 60 * 60 * 1_000
    : false;
  const blocked =
    !connection || connection.status !== 'active' || !binding || binding.status !== 'active';
  return {
    provider: 'bing_webmaster',
    enabled: true,
    site_id: row.site.id,
    grant_uid: connection?.connectionUid ?? null,
    grant: {
      status: connection?.status ?? 'not_connected',
      auth_mode: connection?.authMode ?? null,
      authorization_version: connection?.authorizationVersion ?? null,
    },
    binding: {
      status: binding?.status ?? 'unconfigured',
      configured: Boolean(binding?.bingSiteUrl),
      binding_version: binding?.bindingVersion ?? null,
    },
    effective_route: {
      status: blocked ? 'unconfigured' : 'active',
      source: blocked ? 'none' : 'managed',
      configured: !blocked,
    },
    health: {
      status: binding?.lastHealthStatus ?? connection?.lastHealthStatus ?? 'unknown',
      checked_at: binding?.lastHealthCheckAt ?? connection?.lastHealthCheckAt ?? null,
      error: binding?.lastHealthError ?? connection?.lastHealthError ?? null,
    },
    provider_freshness: 'unknown' as const,
    sync_freshness: syncFresh
      ? ('fresh' as const)
      : binding?.lastSyncAt
        ? ('stale' as const)
        : ('missing' as const),
    coverage: 'unknown' as const,
    permission_lost: connection?.status === 'reconnect_required',
    aggregate: blocked
      ? ('blocked' as const)
      : binding?.lastHealthStatus === 'fail' || !syncFresh
        ? ('needs_attention' as const)
        : ('ready' as const),
  };
}
