import crypto from 'node:crypto';
import {
  clearPlatformOAuthAppCredentials,
  readPlatformOAuthAppCredentials,
  savePlatformOAuthAppCredentials,
} from '@/lib/integration-control-plane/platform-oauth-app';
import { currentCiphertextKeyId, encrypt, decrypt } from './crypto';
import {
  appSettings,
  gscConnections,
  gscWorkspaceConnections,
  gscOAuthSessions,
  gscOAuthCleanups,
  gscSiteConnections,
  gscSiteLinks,
  gscDaily,
  gscDailyPages,
  gscDailyTotals,
  gscDailyCountries,
  gscDailyDevices,
  gscDailyQueryPage,
  gscDailyAiTotals,
  gscDailyAiPages,
  gscTrends,
  gscPageTrends,
  gscSitemapSnapshots,
  gscIndexSamples,
  sites,
} from '@/db/schema';
import {
  buildSearchAnalyticsBody,
  GSC_GENERATIVE_AI_AVAILABLE_FROM,
  type GscSearchAnalyticsScope,
  type GscSearchAnalyticsType,
} from './gsc-generative-ai';
import { db } from './db';
import { systemDb } from './db/tenant';
import { and, asc, eq, gt, inArray, isNull, lt, ne, or, sql } from 'drizzle-orm';
import { hashGscOAuthState } from './gsc-oauth-state';
import { insertTransactionalCredentialAudit } from './transactional-audit';
import { oauthGrantPurposeForStatus } from './integration-control-plane/grant-lifecycle';
import type { IntegrationGrantStatus } from './integration-control-plane/contracts';
import { providerReadFetch } from './integration-control-plane/provider-readback';
import {
  GscIntegrationError,
  GscProviderError,
  isGscCredentialInvalidError,
  validateGscReauthorizationCandidate,
} from './gsc-reauthorization';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';

// Node's built-in fetch has no default timeout — a silently-hung Google
// endpoint would leave the OAuth/Search-Console call pending forever and,
// since these run inside setInterval cron ticks, pile up and starve the
// event loop + connection pool. Cap every outbound Google call.
const GSC_FETCH_TIMEOUT_MS = 30_000;
const SCOPES =
  'https://www.googleapis.com/auth/webmasters.readonly https://www.googleapis.com/auth/analytics.readonly https://www.googleapis.com/auth/userinfo.email';

function gscConnectionMutationLockKey(orgId: string, connectionId: number): string {
  return `gsc-connection-mutation:${orgId}:${connectionId}`;
}

function gscGrantMutationLockKey(orgId: string): string {
  return `gsc-grant:${orgId}`;
}

export type GscConnectionSource = 'workspace' | 'site_legacy';

export type GscRuntimeConnection = {
  refreshToken: string;
  ciphertextKeyId?: string | null;
  googleEmail: string | null;
  source: GscConnectionSource;
  connectionId?: number;
  connectionUid?: string;
  authorizationVersion?: number;
  credentialVersion?: number;
  status?: string;
  healthStatus?: string | null;
  healthCheckedAt?: Date | null;
  healthError?: string | null;
};

// ───── platform OAuth app credentials ─────

const GSC_OAUTH_APP_KEYS = {
  idKey: 'gsc_client_id',
  secretKey: 'gsc_client_secret',
  envId: 'GSC_OAUTH_CID',
  envSecret: 'GSC_OAUTH_SECRET',
} as const;

export async function getGscCredentials() {
  // Compatibility fallback for deployments that stored the platform OAuth
  // app before it became part of the deployment environment contract.
  return readPlatformOAuthAppCredentials(GSC_OAUTH_APP_KEYS);
}

export async function saveGscCredentials({
  clientId,
  clientSecret,
}: {
  clientId: string;
  clientSecret: string;
}) {
  await savePlatformOAuthAppCredentials({
    keys: GSC_OAUTH_APP_KEYS,
    clientId,
    clientSecret,
  });
}

export async function clearGscCredentials() {
  await clearPlatformOAuthAppCredentials({ keys: GSC_OAUTH_APP_KEYS });
}

export async function isGscConfigured() {
  const { clientId, clientSecret } = await getGscCredentials();
  return !!(clientId && clientSecret);
}

// ───── redirect URI auto-detection ─────

export function getRedirectUri(req) {
  const proto = (req.headers['x-forwarded-proto'] || (req.socket?.encrypted ? 'https' : 'http'))
    .split(',')[0]
    .trim();
  const host = (req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000')
    .split(',')[0]
    .trim();
  return `${proto}://${host}/api/auth/google/callback`;
}

const GSC_OAUTH_STATE_TTL_MS = 10 * 60 * 1_000;

export async function createGscOAuthSession({
  state,
  orgId,
  userId,
  siteId,
  connectionUid = null,
  redirectUri,
}: {
  state: string;
  orgId: string;
  userId: string;
  siteId: number | null;
  connectionUid?: string | null;
  redirectUri: string;
}) {
  const targetConnectionUid =
    typeof connectionUid === 'string' && connectionUid.trim() ? connectionUid.trim() : null;
  await systemDb.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(hashtext(${gscGrantMutationLockKey(orgId)}))
    `);
    // OAuth attempts are short-lived coordination rows, not an audit log.
    // Remove abandoned transactions before inserting the next one so a
    // verifier never treats normal timeout leftovers as a live invariant.
    await tx.delete(gscOAuthSessions).where(lt(gscOAuthSessions.expiresAt, new Date()));
    await tx
      .update(gscOAuthSessions)
      .set({ consumedAt: new Date() })
      .where(and(eq(gscOAuthSessions.orgId, orgId), isNull(gscOAuthSessions.consumedAt)));
    let authorizationVersion = 0;
    if (targetConnectionUid) {
      const [connection] = await tx
        .select({
          status: gscWorkspaceConnections.status,
          authorizationVersion: gscWorkspaceConnections.authorizationVersion,
        })
        .from(gscWorkspaceConnections)
        .where(
          and(
            eq(gscWorkspaceConnections.orgId, orgId),
            eq(gscWorkspaceConnections.connectionUid, targetConnectionUid),
          ),
        )
        .for('update')
        .limit(1);
      if (!connection) {
        throw new GscIntegrationError(
          'connection_not_found',
          'Google workspace connection not found.',
          404,
        );
      }
      if (!oauthGrantPurposeForStatus(connection.status as IntegrationGrantStatus)) {
        throw new GscIntegrationError(
          'connection_disconnect_required',
          'The current Google grant cannot start a new authorization.',
          409,
        );
      }
      authorizationVersion = connection.authorizationVersion;
    }
    await tx.insert(gscOAuthSessions).values({
      stateHash: hashGscOAuthState(state),
      orgId,
      userId,
      siteId,
      targetConnectionUid,
      authorizationVersion,
      redirectUri,
      expiresAt: new Date(Date.now() + GSC_OAUTH_STATE_TTL_MS),
    });
  });
}

/**
 * Consume the OAuth transaction exactly once.  Every attribute is part of the
 * update predicate so changing the active organization, human, site, or host
 * between start and callback cannot attach a Google grant to a new target.
 */
export async function consumeGscOAuthSession({
  state,
  orgId,
  userId,
  siteId,
  redirectUri,
}: {
  state: string;
  orgId: string;
  userId: string;
  siteId: number | null;
  redirectUri: string;
}) {
  const predicates = [
    eq(gscOAuthSessions.stateHash, hashGscOAuthState(state)),
    eq(gscOAuthSessions.orgId, orgId),
    eq(gscOAuthSessions.userId, userId),
    eq(gscOAuthSessions.redirectUri, redirectUri),
    gt(gscOAuthSessions.expiresAt, new Date()),
    isNull(gscOAuthSessions.consumedAt),
    siteId == null ? isNull(gscOAuthSessions.siteId) : eq(gscOAuthSessions.siteId, siteId),
  ];
  const [row] = await systemDb
    .update(gscOAuthSessions)
    .set({ consumedAt: sql`now()` })
    .where(and(...predicates))
    .returning({
      stateHash: gscOAuthSessions.stateHash,
      authorizationVersion: gscOAuthSessions.authorizationVersion,
      targetConnectionUid: gscOAuthSessions.targetConnectionUid,
    });
  return row ?? null;
}

// ───── OAuth flow ─────

export function buildAuthUrl({ clientId, redirectUri, state }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPES,
    access_type: 'offline',
    prompt: 'consent',
    state,
  });
  return `${AUTH_URL}?${params.toString()}`;
}

export async function exchangeCodeForTokens({ code, redirectUri }) {
  const { clientId, clientSecret } = await getGscCredentials();
  if (!clientId || !clientSecret) throw new Error('GSC not configured');
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
    signal: AbortSignal.timeout(GSC_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Token exchange failed: ${await res.text()}`);
  return parseGoogleTokenResponse(await res.json(), 'Token exchange');
}

export async function refreshAccessToken(refreshToken) {
  const { clientId, clientSecret } = await getGscCredentials();
  if (!clientId || !clientSecret) throw new Error('GSC not configured');
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
    signal: AbortSignal.timeout(GSC_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    let providerCode: unknown;
    try {
      providerCode = objectRecord(await res.json())?.error;
    } catch {
      providerCode = null;
    }
    throw new GscProviderError(
      res.status === 400 && providerCode === 'invalid_grant'
        ? 'credential_invalid'
        : 'provider_request_failed',
    );
  }
  const data = parseGoogleTokenResponse(await res.json(), 'Token refresh');
  return data.access_token;
}

type GoogleTokenResponse = {
  access_token: string;
  refresh_token?: string;
};

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseGoogleTokenResponse(value: unknown, operation: string): GoogleTokenResponse {
  const data = objectRecord(value);
  if (!data || typeof data.access_token !== 'string' || !data.access_token) {
    throw new Error(`${operation} returned an invalid token response`);
  }
  if (
    data.refresh_token !== undefined &&
    (typeof data.refresh_token !== 'string' || !data.refresh_token)
  ) {
    throw new Error(`${operation} returned an invalid refresh token`);
  }
  return {
    access_token: data.access_token,
    ...(typeof data.refresh_token === 'string' ? { refresh_token: data.refresh_token } : {}),
  };
}

export type GscOAuthRevokeOutcome = 'revoked' | 'already_revoked';

export class GscOAuthRevokeError extends Error {
  readonly code = 'oauth_revoke_failed';

  constructor() {
    super('Google OAuth authorization could not be revoked.');
    this.name = 'GscOAuthRevokeError';
  }
}

/**
 * Google documents RFC 7009 token revocation at this endpoint. Only an
 * explicit invalid/unknown-token error on HTTP 400 is terminally equivalent to
 * already revoked. Every other non-2xx response leaves the encrypted token in
 * the retired row for an explicit retry.
 */
export async function revokeGoogleOAuthToken(token: string): Promise<GscOAuthRevokeOutcome> {
  if (!token.trim()) throw new GscOAuthRevokeError();
  let response: Response;
  try {
    response = await fetch('https://oauth2.googleapis.com/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }),
      signal: AbortSignal.timeout(GSC_FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new GscOAuthRevokeError();
  }
  if (response.ok) return 'revoked';
  if (response.status === 400) {
    try {
      const body = await response.text();
      if (body.length <= 64 * 1024) {
        const parsed = JSON.parse(body) as { error?: unknown };
        if (
          parsed &&
          (parsed.error === 'invalid_token' ||
            parsed.error === 'token_not_found' ||
            parsed.error === 'unknown_token')
        ) {
          return 'already_revoked';
        }
      }
    } catch {
      // An undocumented/invalid 400 is retryable; never infer terminal state
      // from an unreadable provider response.
    }
  }
  throw new GscOAuthRevokeError();
}

export async function recordGscOAuthCleanup(input: {
  orgId: string;
  siteId: number | null;
  stateHash: string;
  refreshToken: string;
  auditActorEmail: string;
}): Promise<void> {
  await systemDb.transaction(async (tx) => {
    const [row] = await tx
      .insert(gscOAuthCleanups)
      .values({
        cleanupUid: `gsc_cleanup_${crypto.randomUUID().replaceAll('-', '')}`,
        orgId: input.orgId,
        siteId: input.siteId,
        stateHash: input.stateHash,
        encryptedRefreshToken: encrypt(input.refreshToken),
        ciphertextKeyId: currentCiphertextKeyId(),
        status: 'revocation_failed',
        lastError: 'oauth_revoke_failed',
      })
      .returning({ id: gscOAuthCleanups.id });
    if (!row) throw new GscOAuthRevokeError();
    await insertTransactionalCredentialAudit(tx, {
      actor: { userId: null, email: input.auditActorEmail },
      auditScope: 'tenant',
      orgId: input.orgId,
      action: 'gsc.oauth_callback_cleanup_pending',
      targetType: 'gsc_oauth_cleanup',
      targetId: row.id,
      siteId: input.siteId,
      metadata: { code: 'oauth_revoke_failed' },
    });
  });
}

export async function retryGscOAuthCleanups(orgId: string, auditActorEmail: string): Promise<void> {
  const rows = await systemDb
    .select()
    .from(gscOAuthCleanups)
    .where(
      and(eq(gscOAuthCleanups.orgId, orgId), eq(gscOAuthCleanups.status, 'revocation_failed')),
    );
  let failed = false;
  for (const row of rows) {
    const token = getDecryptedRefreshToken({
      refreshToken: row.encryptedRefreshToken,
      ciphertextKeyId: row.ciphertextKeyId,
    });
    if (!token) {
      failed = true;
      continue;
    }
    let providerRevoke: GscOAuthRevokeOutcome;
    try {
      providerRevoke = await revokeGoogleOAuthToken(token);
    } catch {
      failed = true;
      continue;
    }
    await systemDb.transaction(async (tx) => {
      const [updated] = await tx
        .update(gscOAuthCleanups)
        .set({
          status: 'disconnected',
          encryptedRefreshToken: null,
          ciphertextKeyId: null,
          resolvedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(gscOAuthCleanups.id, row.id),
            eq(gscOAuthCleanups.orgId, orgId),
            eq(gscOAuthCleanups.status, 'revocation_failed'),
          ),
        )
        .returning({ id: gscOAuthCleanups.id });
      if (!updated) return;
      await insertTransactionalCredentialAudit(tx, {
        actor: { userId: null, email: auditActorEmail },
        auditScope: 'tenant',
        orgId,
        action: 'gsc.oauth_callback_cleanup_disconnected',
        targetType: 'gsc_oauth_cleanup',
        targetId: row.id,
        siteId: row.siteId,
        metadata: { provider_revoke: providerRevoke },
      });
    });
  }
  if (failed) throw new GscOAuthRevokeError();
}

export async function fetchUserEmail(accessToken) {
  const res = await providerReadFetch(
    'https://www.googleapis.com/oauth2/v2/userinfo',
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    },
    { timeoutMs: GSC_FETCH_TIMEOUT_MS },
  );
  if (!res.ok) return null;
  const data = objectRecord(await res.json());
  return data && typeof data.email === 'string' && data.email.length <= 320 ? data.email : null;
}

// ───── Search Console API ─────

export async function listGscProperties(accessToken) {
  const res = await providerReadFetch(
    'https://searchconsole.googleapis.com/webmasters/v3/sites',
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    },
    { timeoutMs: GSC_FETCH_TIMEOUT_MS },
  );
  if (!res.ok) throw new GscProviderError('provider_request_failed');
  const data = objectRecord(await res.json());
  const entries = data && Array.isArray(data.siteEntry) ? data.siteEntry : [];
  return entries.filter((entry): entry is Record<string, unknown> => {
    const property = objectRecord(entry);
    return (
      property !== null &&
      typeof property.siteUrl === 'string' &&
      typeof property.permissionLevel === 'string' &&
      property.permissionLevel !== 'siteUnverifiedUser'
    );
  });
}

// ───── Google Analytics 4 (GA4) Admin & Data API ─────

export type Ga4PropertySummary = {
  propertyId: string;
  displayName: string;
  accountName: string;
};

export type SiteGa4Binding = {
  propertyId: string;
  displayName: string;
  googleEmail: string | null;
  workspaceConnectionId?: number | null;
  connectionUid?: string | null;
};

export function parseSiteGa4Binding(rawValue: string | null | undefined): SiteGa4Binding | null {
  if (!rawValue) return null;
  try {
    const parsed = JSON.parse(rawValue) as Partial<SiteGa4Binding>;
    if (typeof parsed?.propertyId !== 'string' || !parsed.propertyId.trim()) return null;
    const workspaceConnectionId =
      typeof parsed.workspaceConnectionId === 'number' &&
      Number.isInteger(parsed.workspaceConnectionId) &&
      parsed.workspaceConnectionId > 0
        ? parsed.workspaceConnectionId
        : null;
    const connectionUid =
      typeof parsed.connectionUid === 'string' && parsed.connectionUid.trim()
        ? parsed.connectionUid.trim()
        : null;
    return {
      propertyId: parsed.propertyId.trim(),
      displayName:
        typeof parsed.displayName === 'string' && parsed.displayName.trim()
          ? parsed.displayName.trim()
          : parsed.propertyId.trim(),
      googleEmail: typeof parsed.googleEmail === 'string' ? parsed.googleEmail : null,
      ...(workspaceConnectionId != null ? { workspaceConnectionId } : {}),
      ...(connectionUid ? { connectionUid } : {}),
    };
  } catch {
    return null;
  }
}

export async function listGa4PropertiesDetailed(accessToken: string): Promise<{
  properties: Ga4PropertySummary[];
  error: string | null;
}> {
  const res = await providerReadFetch(
    'https://analyticsadmin.googleapis.com/v1beta/accountSummaries?pageSize=200',
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    },
    { timeoutMs: GSC_FETCH_TIMEOUT_MS },
  );
  if (!res.ok) {
    const errPayload = objectRecord(await res.json().catch(() => null));
    const errRecord = objectRecord(errPayload?.error);
    const errMessage = typeof errRecord?.message === 'string' ? errRecord.message : '';
    const errStatus = typeof errRecord?.status === 'string' ? errRecord.status : '';
    if (
      res.status === 403 &&
      (errMessage.includes('has not been used in project') ||
        errMessage.includes('disabled') ||
        errStatus === 'PERMISSION_DENIED')
    ) {
      if (errMessage.includes('has not been used in project') || errMessage.includes('disabled')) {
        return {
          properties: [],
          error: 'Google Analytics Admin API is not enabled on the Google Cloud OAuth project.',
        };
      }
      return {
        properties: [],
        error:
          'Google Analytics permission denied for this Google account. Verify GA4 access or reconnect Google.',
      };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        properties: [],
        error:
          'Google Analytics permission denied for this Google account. Verify GA4 access or reconnect Google.',
      };
    }
    return {
      properties: [],
      error: `Google Analytics returned HTTP ${res.status}.`,
    };
  }
  const data = objectRecord(await res.json());
  const summaries = data && Array.isArray(data.accountSummaries) ? data.accountSummaries : [];
  const out: Ga4PropertySummary[] = [];
  for (const rawAccount of summaries) {
    const acc = objectRecord(rawAccount);
    if (!acc) continue;
    const accountName = typeof acc.displayName === 'string' ? acc.displayName : 'Google Analytics';
    const propList = Array.isArray(acc.propertySummaries) ? acc.propertySummaries : [];
    for (const rawProp of propList) {
      const prop = objectRecord(rawProp);
      if (!prop || typeof prop.property !== 'string') continue;
      out.push({
        propertyId: prop.property,
        displayName:
          typeof prop.displayName === 'string' && prop.displayName.trim()
            ? prop.displayName.trim()
            : prop.property,
        accountName,
      });
    }
  }
  return { properties: out, error: null };
}

export async function listGa4Properties(accessToken: string): Promise<Ga4PropertySummary[]> {
  const result = await listGa4PropertiesDetailed(accessToken);
  return result.properties;
}

export async function getSiteGa4Property(siteId: number): Promise<SiteGa4Binding | null> {
  const key = `ga4_site_${siteId}`;
  const [row] = await db.select().from(appSettings).where(eq(appSettings.key, key));
  return parseSiteGa4Binding(row?.value);
}

export async function saveSiteGa4Property(
  siteId: number,
  binding: SiteGa4Binding | null,
): Promise<void> {
  const key = `ga4_site_${siteId}`;
  if (!binding) {
    await db.delete(appSettings).where(eq(appSettings.key, key));
    return;
  }
  const value = JSON.stringify(binding);
  await db
    .insert(appSettings)
    .values({ key, value })
    .onConflictDoUpdate({
      target: appSettings.key,
      set: { value, updatedAt: new Date() },
    });
}

async function getSiteGa4Connection(
  siteId: number,
  binding: SiteGa4Binding,
): Promise<GscRuntimeConnection | null> {
  const [site] = await systemDb
    .select({ orgId: sites.orgId })
    .from(sites)
    .where(eq(sites.id, siteId));
  if (!site) return null;

  if (binding.workspaceConnectionId != null) {
    const row = await getWorkspaceConnectionById(site.orgId, binding.workspaceConnectionId);
    return row ? normalizeWorkspaceConnection(row) : null;
  }
  if (binding.connectionUid) {
    const row = await getWorkspaceConnectionByUid(site.orgId, binding.connectionUid);
    return row ? normalizeWorkspaceConnection(row) : null;
  }

  // Compatibility for legacy GA4 bindings created before workspaceConnectionId was persisted:
  const activeRows = await listActiveWorkspaceConnections(site.orgId);
  if (binding.googleEmail) {
    const emailMatch = activeRows.find(
      (row) => row.googleEmail?.toLowerCase() === binding.googleEmail?.toLowerCase(),
    );
    if (emailMatch) return normalizeWorkspaceConnection(emailMatch);
  }
  const link = await getSiteLink(siteId);
  if (link?.workspaceConnectionId != null) {
    const linked = activeRows.find((row) => row.id === link.workspaceConnectionId);
    if (linked) return normalizeWorkspaceConnection(linked);
  }
  if (activeRows.length === 1) {
    return normalizeWorkspaceConnection(activeRows[0]!);
  }
  return getSiteConnection(siteId);
}

export async function fetchGa4Overview(
  siteId: number,
  startDate: string,
  endDate: string,
): Promise<{
  kpis: {
    unique_visitors: number;
    page_views: number;
    sessions: number;
    bounce_rate: number;
    avg_duration_sec: number;
    conversion_rate: number;
    conversions: number;
  };
  timeSeries: Array<{
    bucket: string;
    unique_visitors: number;
    page_views: number;
    sessions: number;
  }>;
  channels: Array<{ channel: string; visitors: number; sessions: number; share: number }>;
  pages: Array<{ pathname: string; views: number; visitors: number }>;
  countries: Array<{ country: string; visitors: number }>;
} | null> {
  const binding = await getSiteGa4Property(siteId);
  if (!binding?.propertyId) return null;
  const conn = await getSiteGa4Connection(siteId, binding);
  if (!conn) return null;
  const refreshToken = getDecryptedRefreshToken(conn);
  if (!refreshToken) return null;

  try {
    const accessToken = await refreshAccessToken(refreshToken);
    const propPath = binding.propertyId.startsWith('properties/')
      ? binding.propertyId
      : `properties/${binding.propertyId}`;
    const url = `https://analyticsdata.googleapis.com/v1beta/${propPath}:batchRunReports`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        requests: [
          {
            dateRanges: [{ startDate, endDate }],
            dimensions: [{ name: 'date' }],
            metrics: [
              { name: 'activeUsers' },
              { name: 'screenPageViews' },
              { name: 'sessions' },
              { name: 'bounceRate' },
              { name: 'averageSessionDuration' },
              { name: 'conversions' },
            ],
            orderBys: [{ dimension: { dimensionName: 'date' } }],
          },
          {
            dateRanges: [{ startDate, endDate }],
            dimensions: [{ name: 'sessionDefaultChannelGroup' }],
            metrics: [{ name: 'activeUsers' }, { name: 'sessions' }],
            limit: 8,
          },
          {
            dateRanges: [{ startDate, endDate }],
            dimensions: [{ name: 'pagePath' }],
            metrics: [{ name: 'screenPageViews' }, { name: 'activeUsers' }],
            limit: 10,
          },
          {
            dateRanges: [{ startDate, endDate }],
            dimensions: [{ name: 'countryId' }],
            metrics: [{ name: 'activeUsers' }],
            limit: 15,
          },
        ],
      }),
      signal: AbortSignal.timeout(GSC_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const payload = (await res.json()) as {
      reports?: Array<{
        rows?: Array<{
          dimensionValues?: Array<{ value?: string }>;
          metricValues?: Array<{ value?: string }>;
        }>;
      }>;
    };
    const [dailyReport, channelReport, pageReport, countryReport] = payload.reports ?? [];

    let totalVisitors = 0;
    let totalViews = 0;
    let totalSessions = 0;
    let weightedBounce = 0;
    let weightedDuration = 0;
    let totalConversions = 0;

    const timeSeries = (dailyReport?.rows ?? []).map((row) => {
      const rawDate = row.dimensionValues?.[0]?.value ?? '';
      const formattedDate =
        rawDate.length === 8
          ? `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`
          : rawDate;
      const uv = Number(row.metricValues?.[0]?.value ?? 0);
      const pv = Number(row.metricValues?.[1]?.value ?? 0);
      const sess = Number(row.metricValues?.[2]?.value ?? 0);
      const br = Number(row.metricValues?.[3]?.value ?? 0);
      const dur = Number(row.metricValues?.[4]?.value ?? 0);
      const conv = Number(row.metricValues?.[5]?.value ?? 0);

      totalVisitors += uv;
      totalViews += pv;
      totalSessions += sess;
      weightedBounce += br * sess;
      weightedDuration += dur * sess;
      totalConversions += conv;

      return {
        bucket: formattedDate,
        unique_visitors: uv,
        page_views: pv,
        sessions: sess,
      };
    });

    const channels = (channelReport?.rows ?? []).map((row) => {
      const visitors = Number(row.metricValues?.[0]?.value ?? 0);
      const sessions = Number(row.metricValues?.[1]?.value ?? 0);
      return {
        channel: row.dimensionValues?.[0]?.value || 'Direct',
        visitors,
        sessions,
        share: totalVisitors > 0 ? visitors / totalVisitors : 0,
      };
    });

    const pages = (pageReport?.rows ?? []).map((row) => ({
      pathname: row.dimensionValues?.[0]?.value || '/',
      views: Number(row.metricValues?.[0]?.value ?? 0),
      visitors: Number(row.metricValues?.[1]?.value ?? 0),
    }));

    const countries = (countryReport?.rows ?? [])
      .map((row) => ({
        country: row.dimensionValues?.[0]?.value || '',
        visitors: Number(row.metricValues?.[0]?.value ?? 0),
      }))
      .filter((c) => c.country && c.country !== '(not set)');

    return {
      kpis: {
        unique_visitors: totalVisitors,
        page_views: totalViews,
        sessions: totalSessions,
        bounce_rate: totalSessions > 0 ? weightedBounce / totalSessions : 0,
        avg_duration_sec: totalSessions > 0 ? Math.round(weightedDuration / totalSessions) : 0,
        conversion_rate: totalVisitors > 0 ? totalConversions / totalVisitors : 0,
        conversions: totalConversions,
      },
      timeSeries,
      channels,
      pages,
      countries,
    };
  } catch {
    return null;
  }
}

export type GscSitemapRow = {
  path: string;
  type: string;
  isPending: boolean;
  isSitemapsIndex: boolean;
  lastSubmitted: string | null;
  lastDownloaded: string | null;
  errors: number;
  warnings: number;
  submittedUrls: number;
  indexedUrls: number;
};

export type GscSitemapHealth = {
  rows: GscSitemapRow[];
  totals: {
    sitemaps: number;
    pending: number;
    errors: number;
    warnings: number;
    submittedUrls: number;
    indexedUrls: number;
  };
  checkedAt: string;
};

export function normalizeGscSitemaps(value: unknown): GscSitemapRow[] {
  const data = objectRecord(value);
  const sitemaps = data && Array.isArray(data.sitemap) ? data.sitemap : [];
  return sitemaps
    .map((entry): GscSitemapRow | null => {
      const sitemap = objectRecord(entry);
      if (!sitemap || typeof sitemap.path !== 'string') return null;
      const path = sitemap.path.trim();
      if (!path || path.length > 2_048) return null;
      const contents = Array.isArray(sitemap.contents) ? sitemap.contents : [];
      return {
        path,
        type:
          typeof sitemap.type === 'string' && sitemap.type.length <= 100 ? sitemap.type : 'unknown',
        isPending: sitemap.isPending === true,
        isSitemapsIndex: sitemap.isSitemapsIndex === true,
        lastSubmitted: providerTimestamp(sitemap.lastSubmitted),
        lastDownloaded: providerTimestamp(sitemap.lastDownloaded),
        errors: providerCount(sitemap.errors),
        warnings: providerCount(sitemap.warnings),
        submittedUrls: contents.reduce((sum, content) => {
          const row = objectRecord(content);
          return sum + providerCount(row?.submitted);
        }, 0),
        indexedUrls: contents.reduce((sum, content) => {
          const row = objectRecord(content);
          return sum + providerCount(row?.indexed);
        }, 0),
      };
    })
    .filter((row): row is GscSitemapRow => row !== null)
    .sort(
      (a, b) =>
        Number(b.errors > 0) - Number(a.errors > 0) ||
        Number(b.warnings > 0) - Number(a.warnings > 0) ||
        a.path.localeCompare(b.path),
    );
}

export async function getGscSitemapHealth(siteId: number): Promise<GscSitemapHealth> {
  const [connection, link] = await Promise.all([getSiteConnection(siteId), getSiteLink(siteId)]);
  if (!connection || !link || link.status !== 'active') {
    throw new GscProviderError('provider_request_failed');
  }
  const refreshToken = getDecryptedRefreshToken(connection);
  if (!refreshToken) throw new GscProviderError('credential_invalid');
  const accessToken = await refreshAccessToken(refreshToken);
  const url = `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(link.gscProperty)}/sitemaps`;
  const response = await providerReadFetch(
    url,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    },
    { timeoutMs: GSC_FETCH_TIMEOUT_MS },
  );
  if (!response.ok) {
    throw new GscProviderError(
      response.status === 401 || response.status === 403
        ? 'credential_invalid'
        : 'provider_request_failed',
    );
  }
  const rows = normalizeGscSitemaps(await response.json());
  return {
    rows,
    totals: {
      sitemaps: rows.length,
      pending: rows.filter((row) => row.isPending).length,
      errors: rows.reduce((sum, row) => sum + row.errors, 0),
      warnings: rows.reduce((sum, row) => sum + row.warnings, 0),
      submittedUrls: rows.reduce((sum, row) => sum + row.submittedUrls, 0),
      indexedUrls: rows.reduce((sum, row) => sum + row.indexedUrls, 0),
    },
    checkedAt: new Date().toISOString(),
  };
}

function providerTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 100 || Number.isNaN(Date.parse(value)))
    return null;
  return new Date(value).toISOString();
}

function providerCount(value: unknown): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : 0;
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : 0;
}

export {
  GSC_GENERATIVE_AI_AVAILABLE_FROM,
  type GscSearchAnalyticsScope,
  type GscSearchAnalyticsType,
};

export async function querySearchAnalytics({
  accessToken,
  property,
  startDate,
  endDate,
  dimensions = ['query', 'page'],
  rowLimit = 25000,
  startRow = undefined,
  dimensionFilterGroups = undefined,
  scope = undefined,
  type = undefined,
}: {
  accessToken: string;
  property: string;
  startDate: string;
  endDate: string;
  dimensions?: string[];
  rowLimit?: number;
  startRow?: number;
  dimensionFilterGroups?: unknown;
  scope?: GscSearchAnalyticsScope;
  type?: GscSearchAnalyticsType;
}) {
  const url = `https://searchconsole.googleapis.com/webmasters/v3/sites/${encodeURIComponent(property)}/searchAnalytics/query`;
  const body = buildSearchAnalyticsBody({
    startDate,
    endDate,
    dimensions,
    rowLimit,
    startRow,
    dimensionFilterGroups,
    scope,
    type,
  });
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(GSC_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    // Classify at the provider boundary: a revoked or under-scoped grant is
    // a credential failure (drives reconnect_required downstream), never a
    // transient sync error. Raw provider text stays out of the message —
    // it can carry account/property detail.
    throw new GscProviderError(
      res.status === 401 || res.status === 403 ? 'credential_invalid' : 'provider_request_failed',
    );
  }
  const data = objectRecord(await res.json());
  return data && Array.isArray(data.rows) ? data.rows : [];
}

// ───── Legacy global Google connection (singleton row id=1) ─────

export async function getConnection() {
  const [row] = await db.select().from(gscConnections).where(eq(gscConnections.id, 1));
  return row ?? null;
}

type WorkspaceConnectionRow = typeof gscWorkspaceConnections.$inferSelect;

function normalizeWorkspaceConnection(row: WorkspaceConnectionRow): GscRuntimeConnection | null {
  if (row.status !== 'active' || !row.encryptedRefreshToken) return null;
  return {
    refreshToken: row.encryptedRefreshToken,
    ciphertextKeyId: row.ciphertextKeyId,
    googleEmail: row.googleEmail,
    source: 'workspace',
    connectionId: row.id,
    connectionUid: row.connectionUid,
    authorizationVersion: row.authorizationVersion,
    credentialVersion: row.credentialVersion,
    status: row.status,
    healthStatus: row.lastHealthStatus,
    healthCheckedAt: row.lastHealthCheckAt,
    healthError: row.lastHealthError,
  };
}

function normalizeLegacyConnection(
  row: {
    refreshToken: string | null;
    ciphertextKeyId?: string | null;
    googleEmail: string | null;
    status?: string | null;
  },
  source: Exclude<GscConnectionSource, 'workspace'>,
): GscRuntimeConnection | null {
  if (row.status != null && row.status !== 'active') return null;
  if (!row.refreshToken) return null;
  return {
    refreshToken: row.refreshToken,
    ciphertextKeyId: row.ciphertextKeyId,
    googleEmail: row.googleEmail,
    source,
    status: row.status ?? 'active',
  };
}

export function presentWorkspaceConnection(row: WorkspaceConnectionRow | null, boundSiteCount = 0) {
  if (!row) return null;
  return {
    id: row.id,
    connection_uid: row.connectionUid,
    provider: 'google_gsc' as const,
    google_email: row.googleEmail,
    status: row.status,
    last_health_status: row.lastHealthStatus ?? 'unknown',
    health: {
      status: row.lastHealthStatus ?? 'unknown',
      checked_at: row.lastHealthCheckAt,
      error: row.lastHealthError,
    },
    bound_site_count: boundSiteCount,
    connected_at: row.connectedAt,
    disconnected_at: row.disconnectedAt,
  };
}

export async function getWorkspaceConnection(
  orgId: string,
): Promise<WorkspaceConnectionRow | null> {
  const [row] = await systemDb
    .select()
    .from(gscWorkspaceConnections)
    .where(
      and(
        eq(gscWorkspaceConnections.orgId, orgId),
        ne(gscWorkspaceConnections.status, 'disconnected'),
      ),
    )
    .orderBy(asc(gscWorkspaceConnections.connectedAt), asc(gscWorkspaceConnections.id))
    .limit(1);
  return row ?? null;
}

export async function getWorkspaceConnectionById(
  orgId: string,
  connectionId: number,
): Promise<WorkspaceConnectionRow | null> {
  const [row] = await systemDb
    .select()
    .from(gscWorkspaceConnections)
    .where(
      and(eq(gscWorkspaceConnections.orgId, orgId), eq(gscWorkspaceConnections.id, connectionId)),
    )
    .limit(1);
  return row ?? null;
}

export async function getWorkspaceConnectionByUid(
  orgId: string,
  connectionUid: string,
): Promise<WorkspaceConnectionRow | null> {
  const [row] = await systemDb
    .select()
    .from(gscWorkspaceConnections)
    .where(
      and(
        eq(gscWorkspaceConnections.orgId, orgId),
        eq(gscWorkspaceConnections.connectionUid, connectionUid),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function listWorkspaceConnections(orgId: string): Promise<WorkspaceConnectionRow[]> {
  return systemDb
    .select()
    .from(gscWorkspaceConnections)
    .where(
      and(
        eq(gscWorkspaceConnections.orgId, orgId),
        ne(gscWorkspaceConnections.status, 'disconnected'),
      ),
    )
    .orderBy(asc(gscWorkspaceConnections.connectedAt), asc(gscWorkspaceConnections.id));
}

export async function listActiveWorkspaceConnections(
  orgId: string,
): Promise<WorkspaceConnectionRow[]> {
  return systemDb
    .select()
    .from(gscWorkspaceConnections)
    .where(
      and(eq(gscWorkspaceConnections.orgId, orgId), eq(gscWorkspaceConnections.status, 'active')),
    )
    .orderBy(asc(gscWorkspaceConnections.connectedAt), asc(gscWorkspaceConnections.id));
}

export async function listWorkspaceConnectionsWithCounts(orgId: string) {
  const rows = await listWorkspaceConnections(orgId);
  if (rows.length === 0) return [];
  const [links, orgSites] = await Promise.all([
    systemDb
      .select({
        siteId: gscSiteLinks.siteId,
        workspaceConnectionId: gscSiteLinks.workspaceConnectionId,
      })
      .from(gscSiteLinks)
      .where(and(eq(gscSiteLinks.orgId, orgId), ne(gscSiteLinks.status, 'disabled'))),
    systemDb.select({ id: sites.id }).from(sites).where(eq(sites.orgId, orgId)),
  ]);
  const ga4Keys = orgSites.map((s) => `ga4_site_${s.id}`);
  const ga4Rows =
    ga4Keys.length > 0
      ? await systemDb
          .select({ key: appSettings.key, value: appSettings.value })
          .from(appSettings)
          .where(inArray(appSettings.key, ga4Keys))
      : [];
  const boundSitesByConnId = new Map<number, Set<number>>();
  const addSite = (connId: number, siteId: number) => {
    let set = boundSitesByConnId.get(connId);
    if (!set) {
      set = new Set<number>();
      boundSitesByConnId.set(connId, set);
    }
    set.add(siteId);
  };
  for (const link of links) {
    if (link.workspaceConnectionId != null) {
      addSite(link.workspaceConnectionId, link.siteId);
    }
  }
  const byUid = new Map(rows.map((r) => [r.connectionUid, r.id]));
  const byEmail = new Map<string, number>();
  for (const r of rows) {
    if (r.googleEmail) byEmail.set(r.googleEmail.toLowerCase(), r.id);
  }
  for (const row of ga4Rows) {
    const match = /^ga4_site_(\d+)$/.exec(row.key);
    if (!match) continue;
    const siteId = Number(match[1]);
    const binding = parseSiteGa4Binding(row.value);
    if (!binding) continue;
    const connId =
      (binding.workspaceConnectionId != null ? binding.workspaceConnectionId : undefined) ??
      (binding.connectionUid ? byUid.get(binding.connectionUid) : undefined) ??
      (binding.googleEmail ? byEmail.get(binding.googleEmail.toLowerCase()) : undefined);
    if (connId != null) {
      addSite(connId, siteId);
    }
  }
  return rows
    .map((row) => presentWorkspaceConnection(row, boundSitesByConnId.get(row.id)?.size ?? 0))
    .filter((item): item is NonNullable<typeof item> => item !== null);
}

export async function saveWorkspaceConnection({
  orgId,
  refreshToken,
  googleEmail,
  visibleProperties,
  createdByUserId,
  siteId = null,
  targetConnectionUid = null,
  auditActorEmail,
  expectedAuthorizationVersion,
}: {
  orgId: string;
  refreshToken: string;
  googleEmail: string | null;
  visibleProperties: string[];
  createdByUserId?: string | null;
  siteId?: number | null;
  targetConnectionUid?: string | null;
  auditActorEmail: string;
  expectedAuthorizationVersion: number;
}): Promise<WorkspaceConnectionRow> {
  const normalizedTargetUid =
    typeof targetConnectionUid === 'string' && targetConnectionUid.trim()
      ? targetConnectionUid.trim()
      : null;
  const normalizedEmail = googleEmail?.trim().toLowerCase() ?? null;
  return systemDb.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(hashtext(${gscGrantMutationLockKey(orgId)}))
    `);
    const [existing] = normalizedTargetUid
      ? await tx
          .select({
            id: gscWorkspaceConnections.id,
            connectionUid: gscWorkspaceConnections.connectionUid,
            googleEmail: gscWorkspaceConnections.googleEmail,
            status: gscWorkspaceConnections.status,
            authorizationVersion: gscWorkspaceConnections.authorizationVersion,
            credentialVersion: gscWorkspaceConnections.credentialVersion,
          })
          .from(gscWorkspaceConnections)
          .where(
            and(
              eq(gscWorkspaceConnections.orgId, orgId),
              eq(gscWorkspaceConnections.connectionUid, normalizedTargetUid),
            ),
          )
          .for('update')
          .limit(1)
      : normalizedEmail
        ? await tx
            .select({
              id: gscWorkspaceConnections.id,
              connectionUid: gscWorkspaceConnections.connectionUid,
              googleEmail: gscWorkspaceConnections.googleEmail,
              status: gscWorkspaceConnections.status,
              authorizationVersion: gscWorkspaceConnections.authorizationVersion,
              credentialVersion: gscWorkspaceConnections.credentialVersion,
            })
            .from(gscWorkspaceConnections)
            .where(
              and(
                eq(gscWorkspaceConnections.orgId, orgId),
                sql`lower(${gscWorkspaceConnections.googleEmail}) = ${normalizedEmail}`,
                ne(gscWorkspaceConnections.status, 'disconnected'),
              ),
            )
            .for('update')
            .limit(1)
        : [];
    if (normalizedTargetUid && !existing) {
      throw new GscIntegrationError(
        'oauth_callback_stale',
        'The Google grant no longer exists.',
        409,
      );
    }
    if (existing) {
      await tx.execute(sql`
        SELECT pg_advisory_xact_lock(
          hashtext(${gscConnectionMutationLockKey(orgId, existing.id)})
        )
      `);
    }
    let purpose: 'connect' | 'reauthorize';
    if (normalizedTargetUid) {
      const targetPurpose = oauthGrantPurposeForStatus(
        existing?.status as IntegrationGrantStatus | null | undefined,
      );
      if (!targetPurpose) {
        throw new GscIntegrationError(
          'connection_disconnect_required',
          'The current Google grant cannot accept this authorization.',
          409,
        );
      }
      if ((existing?.authorizationVersion ?? 0) !== expectedAuthorizationVersion) {
        throw new GscIntegrationError(
          'oauth_callback_stale',
          'Google OAuth callback belongs to a retired authorization generation.',
          409,
        );
      }
      if (normalizedEmail) {
        const [colliding] = await tx
          .select({ id: gscWorkspaceConnections.id })
          .from(gscWorkspaceConnections)
          .where(
            and(
              eq(gscWorkspaceConnections.orgId, orgId),
              sql`lower(${gscWorkspaceConnections.googleEmail}) = ${normalizedEmail}`,
              ne(gscWorkspaceConnections.id, existing!.id),
              ne(gscWorkspaceConnections.status, 'disconnected'),
            ),
          )
          .for('update')
          .limit(1);
        if (colliding) {
          throw new GscIntegrationError(
            'connection_account_already_exists',
            'This Google account is already connected in this workspace.',
            409,
          );
        }
      }
      purpose = targetPurpose;
    } else if (existing) {
      if (
        existing.status === 'disconnecting' ||
        existing.status === 'revocation_failed' ||
        existing.status === 'error'
      ) {
        throw new GscIntegrationError(
          'connection_disconnect_required',
          'The current Google grant cannot accept this authorization.',
          409,
        );
      }
      purpose = 'reauthorize';
    } else {
      purpose = 'connect';
    }
    if (purpose === 'reauthorize') {
      if (!existing) {
        throw new GscIntegrationError(
          'oauth_callback_stale',
          'The Google grant no longer exists.',
          409,
        );
      }
      const bindings = await tx
        .select({ property: gscSiteLinks.gscProperty })
        .from(gscSiteLinks)
        .where(
          and(
            eq(gscSiteLinks.orgId, orgId),
            eq(gscSiteLinks.workspaceConnectionId, existing.id),
            eq(gscSiteLinks.status, 'active'),
          ),
        )
        .for('update');
      validateGscReauthorizationCandidate({
        currentEmail: existing.googleEmail,
        candidateEmail: googleEmail,
        boundProperties: bindings.map((binding) => binding.property),
        visibleProperties,
      });
    }
    const [row] = existing
      ? await tx
          .update(gscWorkspaceConnections)
          .set({
            encryptedRefreshToken: encrypt(refreshToken),
            ciphertextKeyId: currentCiphertextKeyId(),
            credentialVersion: sql`${gscWorkspaceConnections.credentialVersion} + 1`,
            googleEmail,
            createdByUserId: createdByUserId ?? null,
            status: 'active',
            lastHealthStatus: 'ok',
            lastHealthCheckAt: sql`now()`,
            lastHealthError: null,
            disconnectedAt: null,
            connectedAt: sql`now()`,
            updatedAt: sql`now()`,
            authorizationVersion: sql`${gscWorkspaceConnections.authorizationVersion} + 1`,
          })
          .where(
            and(
              eq(gscWorkspaceConnections.orgId, orgId),
              eq(gscWorkspaceConnections.id, existing.id),
              eq(gscWorkspaceConnections.authorizationVersion, existing.authorizationVersion),
            ),
          )
          .returning()
      : await tx
          .insert(gscWorkspaceConnections)
          .values({
            connectionUid: `gsc_${crypto.randomUUID().replaceAll('-', '')}`,
            orgId,
            encryptedRefreshToken: encrypt(refreshToken),
            ciphertextKeyId: currentCiphertextKeyId(),
            googleEmail,
            createdByUserId: createdByUserId ?? null,
            status: 'active',
            lastHealthStatus: 'ok',
            lastHealthCheckAt: sql`now()`,
            lastHealthError: null,
            disconnectedAt: null,
          })
          .returning();
    if (!row) {
      throw new GscIntegrationError(
        'oauth_callback_stale',
        'Google OAuth callback belongs to a retired authorization generation.',
        409,
      );
    }
    if (siteId != null && purpose === 'connect') {
      await tx
        .update(gscSiteLinks)
        .set({
          workspaceConnectionId: row.id,
          status: 'disabled',
          lastError: 'Select a Google Search Console property to finish reconnecting.',
          bindingVersion: sql`${gscSiteLinks.bindingVersion} + 1`,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(gscSiteLinks.orgId, orgId),
            eq(gscSiteLinks.siteId, siteId),
            or(eq(gscSiteLinks.status, 'disabled'), isNull(gscSiteLinks.workspaceConnectionId)),
          ),
        );
    } else if (purpose === 'reauthorize' && existing) {
      await tx
        .update(gscSiteLinks)
        .set({
          lastError: null,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(gscSiteLinks.orgId, orgId),
            eq(gscSiteLinks.workspaceConnectionId, existing.id),
            eq(gscSiteLinks.status, 'active'),
          ),
        );
    }
    await insertTransactionalCredentialAudit(tx, {
      actor: { userId: null, email: auditActorEmail },
      auditScope: 'tenant',
      orgId,
      action: purpose === 'reauthorize' ? 'gsc.workspace_reauthorized' : 'gsc.workspace_connected',
      targetType: 'gsc_workspace_connection',
      targetId: row.id,
      siteId,
      metadata:
        purpose === 'reauthorize' && existing
          ? {
              old_authorization_version: existing.authorizationVersion,
              new_authorization_version: row.authorizationVersion,
              old_credential_version: existing.credentialVersion,
              new_credential_version: row.credentialVersion,
            }
          : undefined,
    });
    return row;
  });
}

export async function checkWorkspaceConnectionHealth(orgId: string, connectionUid: string) {
  const row = await getWorkspaceConnectionByUid(orgId, connectionUid);
  if (!row || row.status !== 'active' || !row.encryptedRefreshToken) {
    throw new Error('Google workspace connection not found');
  }
  const runtime = normalizeWorkspaceConnection(row);
  if (!runtime) throw new Error('Google workspace connection is not active');

  try {
    const refreshToken = getDecryptedRefreshToken(runtime);
    if (!refreshToken) throw new Error('Google workspace authorization is no longer available');
    const accessToken = await refreshAccessToken(refreshToken);
    await listGscProperties(accessToken);
    const [updated] = await systemDb
      .update(gscWorkspaceConnections)
      .set({
        lastHealthCheckAt: sql`now()`,
        lastHealthStatus: 'ok',
        lastHealthError: null,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(gscWorkspaceConnections.orgId, orgId),
          eq(gscWorkspaceConnections.id, row.id),
          eq(gscWorkspaceConnections.status, 'active'),
          eq(gscWorkspaceConnections.authorizationVersion, row.authorizationVersion),
          eq(gscWorkspaceConnections.credentialVersion, row.credentialVersion),
        ),
      )
      .returning({ id: gscWorkspaceConnections.id });
    if (!updated) throw new Error('Google workspace connection changed during health check');
  } catch (error) {
    // Provider responses can contain account, property, or request details.
    // Persist only a stable diagnostic code; callers must never reflect raw
    // upstream text into a tenant response or audit row.
    const credentialInvalid = isGscCredentialInvalidError(error);
    if (credentialInvalid) {
      await markGscWorkspaceReconnectRequired({
        orgId,
        connectionId: row.id,
        authorizationVersion: row.authorizationVersion,
        credentialVersion: row.credentialVersion,
      });
    }
    const message = credentialInvalid ? 'credential_invalid' : 'google_health_check_failed';
    await systemDb
      .update(gscWorkspaceConnections)
      .set({
        ...(credentialInvalid ? { status: 'reconnect_required' } : {}),
        lastHealthCheckAt: sql`now()`,
        lastHealthStatus: 'fail',
        lastHealthError: message,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(gscWorkspaceConnections.orgId, orgId),
          eq(gscWorkspaceConnections.id, row.id),
          eq(gscWorkspaceConnections.status, 'active'),
          eq(gscWorkspaceConnections.authorizationVersion, row.authorizationVersion),
          eq(gscWorkspaceConnections.credentialVersion, row.credentialVersion),
        ),
      );
    throw new Error('Google workspace connection health check failed');
  }

  return getWorkspaceConnectionByUid(orgId, connectionUid);
}

export async function markGscWorkspaceReconnectRequired(input: {
  orgId: string;
  connectionId: number;
  authorizationVersion: number;
  credentialVersion: number;
}): Promise<void> {
  await systemDb
    .update(gscWorkspaceConnections)
    .set({
      status: 'reconnect_required',
      lastHealthCheckAt: new Date(),
      lastHealthStatus: 'fail',
      lastHealthError: 'credential_invalid',
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(gscWorkspaceConnections.orgId, input.orgId),
        eq(gscWorkspaceConnections.id, input.connectionId),
        eq(gscWorkspaceConnections.status, 'active'),
        eq(gscWorkspaceConnections.authorizationVersion, input.authorizationVersion),
        eq(gscWorkspaceConnections.credentialVersion, input.credentialVersion),
      ),
    );
}

export async function disconnectWorkspaceConnection(
  orgId: string,
  connectionUid: string,
  auditActorEmail: string,
) {
  const staged = await systemDb.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT pg_advisory_xact_lock(hashtext(${gscGrantMutationLockKey(orgId)}))
    `);
    const [row] = await tx
      .select()
      .from(gscWorkspaceConnections)
      .where(
        and(
          eq(gscWorkspaceConnections.orgId, orgId),
          eq(gscWorkspaceConnections.connectionUid, connectionUid),
        ),
      )
      .for('update')
      .limit(1);
    if (!row) return null;
    if (row.status === 'disconnected') return { row, token: null, staged: false };
    if (!row.encryptedRefreshToken) throw new GscOAuthRevokeError();

    if (row.status !== 'disconnecting' && row.status !== 'revocation_failed') {
      await tx
        .update(gscSiteLinks)
        .set({
          status: 'disabled',
          lastError: 'gsc_disconnect_in_progress',
          bindingVersion: sql`${gscSiteLinks.bindingVersion} + 1`,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(gscSiteLinks.orgId, orgId),
            eq(gscSiteLinks.workspaceConnectionId, row.id),
            ne(gscSiteLinks.status, 'disabled'),
          ),
        );
      const [updated] = await tx
        .update(gscWorkspaceConnections)
        .set({
          status: 'disconnecting',
          lastHealthStatus: 'fail',
          lastHealthCheckAt: new Date(),
          lastHealthError: 'oauth_revoke_pending',
          authorizationVersion: sql`${gscWorkspaceConnections.authorizationVersion} + 1`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(gscWorkspaceConnections.orgId, orgId),
            eq(gscWorkspaceConnections.id, row.id),
            eq(gscWorkspaceConnections.authorizationVersion, row.authorizationVersion),
            ne(gscWorkspaceConnections.status, 'disconnected'),
          ),
        )
        .returning();
      if (!updated) throw new GscOAuthRevokeError();
      // Invalidate pending OAuth flows targeting this connection (or untargeted
      // flows in the same org) before the external revoke so a late callback
      // cannot revive a retired generation.
      await tx
        .delete(gscOAuthSessions)
        .where(
          and(
            eq(gscOAuthSessions.orgId, orgId),
            or(
              eq(gscOAuthSessions.targetConnectionUid, connectionUid),
              isNull(gscOAuthSessions.targetConnectionUid),
            ),
          ),
        );
      await insertTransactionalCredentialAudit(tx, {
        actor: { userId: null, email: auditActorEmail },
        auditScope: 'tenant',
        orgId,
        action: 'gsc.workspace_connection_disconnect_started',
        targetType: 'gsc_workspace_connection',
        targetId: row.id,
      });
      return {
        row: updated,
        token: getDecryptedRefreshToken({
          refreshToken: updated.encryptedRefreshToken,
          ciphertextKeyId: updated.ciphertextKeyId,
        }),
        staged: true,
      };
    }
    return {
      row,
      token: getDecryptedRefreshToken({
        refreshToken: row.encryptedRefreshToken,
        ciphertextKeyId: row.ciphertextKeyId,
      }),
      staged: false,
    };
  });
  if (!staged) return null;
  if (!staged.staged && staged.row.status === 'disconnected') {
    await retryGscOAuthCleanups(orgId, auditActorEmail);
    return { connection: staged.row, providerRevoke: 'already_disconnected' as const };
  }
  if (!staged.token) throw new GscOAuthRevokeError();
  let providerRevoke: GscOAuthRevokeOutcome;
  try {
    providerRevoke = await revokeGoogleOAuthToken(staged.token);
  } catch {
    const failureRecorded = await systemDb.transaction(async (tx) => {
      const [failed] = await tx
        .update(gscWorkspaceConnections)
        .set({
          status: 'revocation_failed',
          lastHealthStatus: 'fail',
          lastHealthCheckAt: new Date(),
          lastHealthError: 'oauth_revoke_failed',
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(gscWorkspaceConnections.orgId, orgId),
            eq(gscWorkspaceConnections.id, staged.row.id),
            eq(gscWorkspaceConnections.authorizationVersion, staged.row.authorizationVersion),
            inArray(gscWorkspaceConnections.status, ['disconnecting', 'revocation_failed']),
          ),
        )
        .returning({ id: gscWorkspaceConnections.id });
      if (!failed) return false;
      await insertTransactionalCredentialAudit(tx, {
        actor: { userId: null, email: auditActorEmail },
        auditScope: 'tenant',
        orgId,
        action: 'gsc.workspace_connection_revocation_failed',
        targetType: 'gsc_workspace_connection',
        targetId: staged.row.id,
        metadata: { provider_revoke: 'failed' },
      });
      return true;
    });
    if (!failureRecorded) {
      const current = await getWorkspaceConnectionByUid(orgId, connectionUid);
      if (current?.status === 'disconnected') {
        return { connection: current, providerRevoke: 'already_disconnected' as const };
      }
    }
    throw new GscOAuthRevokeError();
  }
  const result = await systemDb.transaction(async (tx) => {
    const [updated] = await tx
      .update(gscWorkspaceConnections)
      .set({
        status: 'disconnected',
        encryptedRefreshToken: null,
        ciphertextKeyId: null,
        disconnectedAt: new Date(),
        lastHealthStatus: 'unknown',
        lastHealthError: null,
        credentialVersion: sql`${gscWorkspaceConnections.credentialVersion} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(gscWorkspaceConnections.orgId, orgId),
          eq(gscWorkspaceConnections.id, staged.row.id),
          eq(gscWorkspaceConnections.authorizationVersion, staged.row.authorizationVersion),
          inArray(gscWorkspaceConnections.status, ['disconnecting', 'revocation_failed']),
        ),
      )
      .returning();
    if (!updated) return null;
    await insertTransactionalCredentialAudit(tx, {
      actor: { userId: null, email: auditActorEmail },
      auditScope: 'tenant',
      orgId,
      action: 'gsc.workspace_connection_disconnected',
      targetType: 'gsc_workspace_connection',
      targetId: staged.row.id,
    });
    return updated;
  });
  if (!result) {
    const current = await getWorkspaceConnectionByUid(orgId, connectionUid);
    if (current?.status === 'disconnected') {
      return { connection: current, providerRevoke: 'already_disconnected' as const };
    }
    throw new GscOAuthRevokeError();
  }
  await retryGscOAuthCleanups(orgId, auditActorEmail);
  return { connection: result, providerRevoke };
}

/**
 * Disconnect the pre-tenancy singleton only through the platform-admin path.
 * `last_error` is the frozen table's compatibility state: it keeps the
 * encrypted refresh token available for an explicit retry when provider
 * revocation is unavailable, instead of deleting the only credential first.
 */
export async function deleteConnection(auditActorEmail: string) {
  const staged = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(gscConnections)
      .where(eq(gscConnections.id, 1))
      .for('update')
      .limit(1);
    if (!row) return null;
    if (row.lastError !== 'oauth_revoke_pending' && row.lastError !== 'oauth_revoke_failed') {
      const [updated] = await tx
        .update(gscConnections)
        .set({ lastError: 'oauth_revoke_pending' })
        .where(
          and(
            eq(gscConnections.id, 1),
            eq(gscConnections.credentialVersion, row.credentialVersion),
          ),
        )
        .returning();
      if (!updated) throw new GscOAuthRevokeError();
      await insertTransactionalCredentialAudit(tx, {
        actor: { userId: null, email: auditActorEmail },
        auditScope: 'platform',
        action: 'gsc.legacy_connection_disconnect_started',
        targetType: 'gsc_connection',
        targetId: 1,
      });
      return { row: updated, token: getDecryptedRefreshToken(updated) };
    }
    return { row, token: getDecryptedRefreshToken(row) };
  });
  if (!staged) return { providerRevoke: 'none' as const };
  if (!staged.token) throw new GscOAuthRevokeError();

  let providerRevoke: GscOAuthRevokeOutcome;
  try {
    providerRevoke = await revokeGoogleOAuthToken(staged.token);
  } catch {
    const failureRecorded = await db.transaction(async (tx) => {
      const [failed] = await tx
        .update(gscConnections)
        .set({ lastError: 'oauth_revoke_failed' })
        .where(
          and(
            eq(gscConnections.id, 1),
            eq(gscConnections.credentialVersion, staged.row.credentialVersion),
            inArray(gscConnections.lastError, ['oauth_revoke_pending', 'oauth_revoke_failed']),
          ),
        )
        .returning({ id: gscConnections.id });
      if (!failed) return false;
      await insertTransactionalCredentialAudit(tx, {
        actor: { userId: null, email: auditActorEmail },
        auditScope: 'platform',
        action: 'gsc.legacy_connection_revocation_failed',
        targetType: 'gsc_connection',
        targetId: 1,
        metadata: { provider_revoke: 'failed' },
      });
      return true;
    });
    if (!failureRecorded) {
      const current = await getConnection();
      if (!current) return { providerRevoke: 'already_disconnected' as const };
    }
    throw new GscOAuthRevokeError();
  }

  const removed = await db.transaction(async (tx) => {
    const [deleted] = await tx
      .delete(gscConnections)
      .where(
        and(
          eq(gscConnections.id, 1),
          eq(gscConnections.credentialVersion, staged.row.credentialVersion),
          inArray(gscConnections.lastError, ['oauth_revoke_pending', 'oauth_revoke_failed']),
        ),
      )
      .returning({ id: gscConnections.id });
    if (!deleted) return false;
    await insertTransactionalCredentialAudit(tx, {
      actor: { userId: null, email: auditActorEmail },
      auditScope: 'platform',
      action: 'gsc.legacy_connection_disconnected',
      targetType: 'gsc_connection',
      targetId: 1,
      metadata: { provider_revoke: providerRevoke },
    });
    return true;
  });
  if (!removed) {
    const current = await getConnection();
    if (!current) return { providerRevoke: 'already_disconnected' as const };
    throw new GscOAuthRevokeError();
  }
  return { providerRevoke };
}

export function getDecryptedRefreshToken(conn) {
  return conn?.refreshToken ? decrypt(conn.refreshToken, conn.ciphertextKeyId) : null;
}

// ───── Site access resolution (explicit binding + safe legacy compatibility) ─────

// The resolver is intentionally fail-closed.  A workspace grant is usable by a
// site only when the site-owned link names that exact grant and is active.  A
// missing link never means "use the workspace grant" and neither the v2 nor
// compatibility path ever reads the pre-tenancy singleton.  That invariant is
// what keeps the tenant boundary fail-closed after S0 retired the cross-tenant fallback.
export async function getSiteConnection(siteId: number): Promise<GscRuntimeConnection | null> {
  const [site] = await systemDb
    .select({ orgId: sites.orgId })
    .from(sites)
    .where(eq(sites.id, siteId));
  if (!site) return null;

  const link = await getSiteLink(siteId);
  if (link?.workspaceConnectionId != null) {
    if (link.status !== 'active' || link.orgId !== site.orgId) return null;
    const workspace = await getWorkspaceConnectionById(site.orgId, link.workspaceConnectionId);
    if (!workspace || workspace.id !== link.workspaceConnectionId) return null;
    return normalizeWorkspaceConnection(workspace);
  }

  const [row] = await systemDb
    .select()
    .from(gscSiteConnections)
    .where(and(eq(gscSiteConnections.siteId, siteId), eq(gscSiteConnections.status, 'active')));
  if (row) return normalizeLegacyConnection(row, 'site_legacy');
  return null;
}

/**
 * Resolve a grant for an explicit site-settings management action. This is
 * intentionally separate from getSiteConnection(): an owner/admin may use an
 * org's active Workspace grant to discover and bind a property's site even
 * before the site has a gsc_site_links row. Runtime analytics never calls
 * this helper, so a Workspace grant is not silently inherited by a Site.
 */
export async function getSiteManagementConnection(
  siteId: number,
  options?: { connectionId?: number | null; connectionUid?: string | null },
): Promise<GscRuntimeConnection | null> {
  const [site] = await systemDb
    .select({ orgId: sites.orgId })
    .from(sites)
    .where(eq(sites.id, siteId));
  if (!site) return null;

  if (options?.connectionId != null) {
    const workspace = await getWorkspaceConnectionById(site.orgId, options.connectionId);
    return workspace ? normalizeWorkspaceConnection(workspace) : null;
  }
  if (options?.connectionUid) {
    const workspace = await getWorkspaceConnectionByUid(site.orgId, options.connectionUid);
    return workspace ? normalizeWorkspaceConnection(workspace) : null;
  }

  const link = await getSiteLink(siteId);
  if (link?.workspaceConnectionId != null) {
    const workspace = await getWorkspaceConnectionById(site.orgId, link.workspaceConnectionId);
    if (!workspace || workspace.id !== link.workspaceConnectionId) return null;
    return normalizeWorkspaceConnection(workspace);
  }

  const activeRows = await listActiveWorkspaceConnections(site.orgId);
  if (activeRows.length > 0) {
    return normalizeWorkspaceConnection(activeRows[0]!);
  }

  return getSiteConnection(siteId);
}

export async function saveSiteConnection(siteId: number, { refreshToken, googleEmail }) {
  await systemDb.transaction(async (tx) => {
    const [existing] = await tx
      .select({ status: gscSiteConnections.status })
      .from(gscSiteConnections)
      .where(eq(gscSiteConnections.siteId, siteId))
      .for('update')
      .limit(1);
    if (existing?.status === 'disconnecting' || existing?.status === 'revocation_failed') {
      throw new Error('Google site connection must finish revocation before reconnecting');
    }
    await tx
      .insert(gscSiteConnections)
      .values({
        siteId,
        refreshToken: encrypt(refreshToken) as string,
        ciphertextKeyId: currentCiphertextKeyId(),
        credentialVersion: 1,
        authorizationVersion: 1,
        status: 'active',
        googleEmail,
      })
      .onConflictDoUpdate({
        target: gscSiteConnections.siteId,
        set: {
          refreshToken: sql`excluded.refresh_token`,
          ciphertextKeyId: sql`excluded.ciphertext_key_id`,
          credentialVersion: sql`${gscSiteConnections.credentialVersion} + 1`,
          authorizationVersion: sql`${gscSiteConnections.authorizationVersion} + 1`,
          status: 'active',
          googleEmail: sql`excluded.google_email`,
          connectedAt: sql`now()`,
          disconnectedAt: null,
          lastError: null,
        },
      });
  });
}

export async function deleteSiteConnection(siteId: number) {
  await db.delete(gscSiteConnections).where(eq(gscSiteConnections.siteId, siteId));
}

// ───── per-site property link ─────

export async function getSiteLink(siteId: number) {
  const [row] = await systemDb
    .select({
      siteId: gscSiteLinks.siteId,
      orgId: gscSiteLinks.orgId,
      workspaceConnectionId: gscSiteLinks.workspaceConnectionId,
      gscProperty: gscSiteLinks.gscProperty,
      status: gscSiteLinks.status,
      bindingUid: gscSiteLinks.bindingUid,
      bindingVersion: gscSiteLinks.bindingVersion,
      lastSyncAt: gscSiteLinks.lastSyncAt,
      aiTotalsSyncedThrough: gscSiteLinks.aiTotalsSyncedThrough,
      aiPagesSyncedThrough: gscSiteLinks.aiPagesSyncedThrough,
      lastError: gscSiteLinks.lastError,
      linkedAt: gscSiteLinks.linkedAt,
      updatedAt: gscSiteLinks.updatedAt,
    })
    .from(gscSiteLinks)
    .innerJoin(sites, and(eq(sites.id, gscSiteLinks.siteId), eq(sites.orgId, gscSiteLinks.orgId)))
    .where(eq(gscSiteLinks.siteId, siteId));
  return row ?? null;
}

type GscDoctorStatus = 'pass' | 'attention' | 'unconfigured';

function freshnessFor(
  lastSyncAt: Date | null | undefined,
  lastError?: string | null,
): GscDoctorStatus {
  if (lastError) return 'attention';
  if (!lastSyncAt) return 'unconfigured';
  const age = Date.now() - lastSyncAt.getTime();
  return age <= 72 * 60 * 60 * 1_000 ? 'pass' : 'attention';
}

function doctorCheck(code: string, status: GscDoctorStatus, message: string) {
  return { code, status, message };
}

/**
 * Read-only, provider-free Doctor snapshot shared by Web/API/agent surfaces.
 * It deliberately reports fixed diagnostic codes rather than raw upstream or
 * database error text, and never refreshes a token or mutates health state.
 */
export async function getGscSiteDoctor(siteId: number) {
  const [site] = await systemDb
    .select({ orgId: sites.orgId })
    .from(sites)
    .where(eq(sites.id, siteId));
  if (!site) return null;

  const link = await getSiteLink(siteId);
  const workspaceGrant =
    link?.workspaceConnectionId != null
      ? await getWorkspaceConnectionById(site.orgId, link.workspaceConnectionId)
      : await getWorkspaceConnection(site.orgId);
  const workspace = link?.workspaceConnectionId != null ? workspaceGrant : null;
  const workspaceMatches = !!workspace && workspace.id === link?.workspaceConnectionId;
  const hasWorkspaceBinding = link?.workspaceConnectionId != null;
  const [legacy] =
    !hasWorkspaceBinding && !workspaceMatches
      ? await systemDb
          .select({
            siteId: gscSiteConnections.siteId,
            status: gscSiteConnections.status,
          })
          .from(gscSiteConnections)
          .where(eq(gscSiteConnections.siteId, siteId))
      : [];
  const linkActive = link?.status === 'active';
  const effectiveSource = workspaceMatches ? 'workspace' : legacy ? 'site_legacy' : 'none';
  const grantStatus: GscDoctorStatus = workspaceGrant
    ? workspaceGrant.status === 'active' && !!workspaceGrant.encryptedRefreshToken
      ? 'pass'
      : 'attention'
    : legacy
      ? 'attention'
      : 'unconfigured';
  const routeStatus: GscDoctorStatus =
    linkActive && (workspaceMatches || !!legacy) ? 'pass' : 'unconfigured';
  const permissionStatus: GscDoctorStatus = workspaceGrant
    ? workspaceGrant.lastHealthStatus === 'ok'
      ? 'pass'
      : 'attention'
    : legacy
      ? 'attention'
      : 'unconfigured';
  const freshnessStatus = freshnessFor(link?.lastSyncAt, link?.lastError);

  return {
    provider: 'google_gsc',
    site_id: siteId,
    grant_uid: workspaceMatches ? (workspaceGrant?.connectionUid ?? null) : null,
    grant_status: workspaceGrant?.status ?? legacy?.status ?? 'not_connected',
    effective_route: {
      source: effectiveSource,
      status: routeStatus,
    },
    sync_at: link?.lastSyncAt ?? null,
    checks: [
      doctorCheck(
        'grant_validity',
        grantStatus,
        grantStatus === 'pass'
          ? 'Google grant is available.'
          : grantStatus === 'attention'
            ? 'Reconnect the Google grant.'
            : 'Connect a Google grant.',
      ),
      doctorCheck(
        'effective_route_drift',
        routeStatus,
        routeStatus === 'pass'
          ? 'Site binding resolves to its configured grant.'
          : 'Select a Google Search Console property for this site.',
      ),
      doctorCheck(
        'sync_freshness',
        freshnessStatus,
        freshnessStatus === 'pass'
          ? 'Recent GSC sync is available.'
          : freshnessStatus === 'attention'
            ? 'GSC sync is stale.'
            : 'No GSC sync has completed.',
      ),
      doctorCheck(
        'permission_scope',
        permissionStatus,
        permissionStatus === 'pass'
          ? 'The last Google permission probe succeeded.'
          : 'Google permission health has not been confirmed.',
      ),
    ],
    manage_url: `/sites/${siteId}/integrations`,
  };
}

export async function getGscWorkspaceDoctor(orgId: string, connectionUid: string) {
  const connection = await getWorkspaceConnectionByUid(orgId, connectionUid);
  if (!connection) return null;
  const bindings = await systemDb
    .select({
      siteId: gscSiteLinks.siteId,
      status: gscSiteLinks.status,
      lastSyncAt: gscSiteLinks.lastSyncAt,
      aiTotalsSyncedThrough: gscSiteLinks.aiTotalsSyncedThrough,
      aiPagesSyncedThrough: gscSiteLinks.aiPagesSyncedThrough,
      lastError: gscSiteLinks.lastError,
    })
    .from(gscSiteLinks)
    .where(
      and(eq(gscSiteLinks.orgId, orgId), eq(gscSiteLinks.workspaceConnectionId, connection.id)),
    );
  const activeBindings = bindings.filter((binding) => binding.status === 'active');
  const syncStatus =
    activeBindings.length === 0
      ? ('unconfigured' as const)
      : activeBindings.every(
            (binding) => freshnessFor(binding.lastSyncAt, binding.lastError) === 'pass',
          )
        ? ('pass' as const)
        : ('attention' as const);
  return {
    provider: 'google_gsc',
    grant_uid: connection.connectionUid,
    effective_route: {
      source: 'workspace',
      status: connection.status === 'active' ? 'pass' : 'attention',
    },
    checks: [
      doctorCheck(
        'grant_validity',
        connection.status === 'active' && !!connection.encryptedRefreshToken ? 'pass' : 'attention',
        connection.status === 'active'
          ? 'Google grant is available.'
          : 'Reconnect the Google grant.',
      ),
      doctorCheck(
        'effective_route_drift',
        activeBindings.length > 0 ? 'pass' : 'unconfigured',
        activeBindings.length > 0
          ? 'At least one site is explicitly bound.'
          : 'No site is bound to this grant.',
      ),
      doctorCheck(
        'sync_freshness',
        syncStatus,
        syncStatus === 'pass'
          ? 'All bound sites have recent syncs.'
          : syncStatus === 'attention'
            ? 'One or more bound sites have stale syncs.'
            : 'No site is bound to this grant.',
      ),
      doctorCheck(
        'permission_scope',
        connection.lastHealthStatus === 'ok' ? 'pass' : 'attention',
        connection.lastHealthStatus === 'ok'
          ? 'The last Google permission probe succeeded.'
          : 'Google permission health has not been confirmed.',
      ),
    ],
    binding_count: activeBindings.length,
    manage_url: '/settings/integrations',
  };
}

export async function linkSiteProperty({
  siteId,
  orgId,
  property,
  workspaceConnectionId = null,
  expectedAuthorizationVersion = null,
  auditActorEmail,
}: {
  siteId: number;
  orgId: string;
  property: string;
  workspaceConnectionId?: number | null;
  expectedAuthorizationVersion?: number | null;
  auditActorEmail: string;
}) {
  await systemDb.transaction(async (tx) => {
    if (workspaceConnectionId != null) {
      await tx.execute(sql`
        SELECT pg_advisory_xact_lock(
          hashtext(${gscConnectionMutationLockKey(orgId, workspaceConnectionId)})
        )
      `);
      const [connection] = await tx
        .select({ id: gscWorkspaceConnections.id })
        .from(gscWorkspaceConnections)
        .where(
          and(
            eq(gscWorkspaceConnections.orgId, orgId),
            eq(gscWorkspaceConnections.id, workspaceConnectionId),
            eq(gscWorkspaceConnections.status, 'active'),
            eq(gscWorkspaceConnections.authorizationVersion, expectedAuthorizationVersion ?? -1),
          ),
        )
        .for('update')
        .limit(1);
      if (!connection) {
        throw new GscIntegrationError(
          'provider_binding_retired',
          'The Google authorization changed while the property was being linked. Review and retry.',
          409,
        );
      }
    }
    const [existingLink] = await tx
      .select({ gscProperty: gscSiteLinks.gscProperty })
      .from(gscSiteLinks)
      .where(eq(gscSiteLinks.siteId, siteId))
      .for('update')
      .limit(1);
    if (existingLink && existingLink.gscProperty !== property) {
      await tx.delete(gscDailyAiTotals).where(eq(gscDailyAiTotals.siteId, siteId));
      await tx.delete(gscDailyAiPages).where(eq(gscDailyAiPages.siteId, siteId));
      await tx.delete(gscSitemapSnapshots).where(eq(gscSitemapSnapshots.siteId, siteId));
      await tx.delete(gscIndexSamples).where(eq(gscIndexSamples.siteId, siteId));
    }
    await tx
      .insert(gscSiteLinks)
      .values({
        siteId,
        orgId,
        workspaceConnectionId,
        gscProperty: property,
        status: 'active',
      })
      .onConflictDoUpdate({
        target: gscSiteLinks.siteId,
        set: {
          orgId,
          workspaceConnectionId,
          gscProperty: sql`excluded.gsc_property`,
          status: 'active',
          lastError: null,
          aiTotalsSyncedThrough: sql`CASE WHEN ${gscSiteLinks.gscProperty} = excluded.gsc_property THEN ${gscSiteLinks.aiTotalsSyncedThrough} ELSE NULL END`,
          aiPagesSyncedThrough: sql`CASE WHEN ${gscSiteLinks.gscProperty} = excluded.gsc_property THEN ${gscSiteLinks.aiPagesSyncedThrough} ELSE NULL END`,
          bindingVersion: sql`${gscSiteLinks.bindingVersion} + 1`,
          updatedAt: sql`now()`,
        },
      });
    await insertTransactionalCredentialAudit(tx, {
      actor: { userId: null, email: auditActorEmail },
      auditScope: 'tenant',
      orgId,
      action: 'gsc.site_property_linked',
      targetType: 'gsc_site_link',
      targetId: siteId,
      siteId,
    });
  });
}

export async function unlinkSite(siteId: number) {
  // Clear every cache table sourced from gsc-sync, otherwise relinking shows
  // stale rows from the previous property.
  await db.delete(gscSiteLinks).where(eq(gscSiteLinks.siteId, siteId));
  await db.delete(gscDaily).where(eq(gscDaily.siteId, siteId));
  await db.delete(gscTrends).where(eq(gscTrends.siteId, siteId));
  await db.delete(gscDailyPages).where(eq(gscDailyPages.siteId, siteId));
  await db.delete(gscDailyTotals).where(eq(gscDailyTotals.siteId, siteId));
  await db.delete(gscDailyCountries).where(eq(gscDailyCountries.siteId, siteId));
  await db.delete(gscDailyDevices).where(eq(gscDailyDevices.siteId, siteId));
  await db.delete(gscDailyQueryPage).where(eq(gscDailyQueryPage.siteId, siteId));
  await db.delete(gscDailyAiTotals).where(eq(gscDailyAiTotals.siteId, siteId));
  await db.delete(gscDailyAiPages).where(eq(gscDailyAiPages.siteId, siteId));
  await db.delete(gscPageTrends).where(eq(gscPageTrends.siteId, siteId));
  await db.delete(gscSitemapSnapshots).where(eq(gscSitemapSnapshots.siteId, siteId));
  await db.delete(gscIndexSamples).where(eq(gscIndexSamples.siteId, siteId));
}

export async function disconnectSiteGsc({
  siteId,
  orgId,
  auditActorEmail,
}: {
  siteId: number;
  orgId: string;
  auditActorEmail: string;
}) {
  const staged = await systemDb.transaction(async (tx) => {
    const [legacy] = await tx
      .select()
      .from(gscSiteConnections)
      .where(eq(gscSiteConnections.siteId, siteId))
      .for('update')
      .limit(1);
    const alreadyDisconnected = legacy?.status === 'disconnected';
    if (
      legacy &&
      !alreadyDisconnected &&
      legacy.status !== 'disconnecting' &&
      legacy.status !== 'revocation_failed'
    ) {
      const [updated] = await tx
        .update(gscSiteConnections)
        .set({
          status: 'disconnecting',
          authorizationVersion: sql`${gscSiteConnections.authorizationVersion} + 1`,
          lastError: 'oauth_revoke_pending',
        })
        .where(
          and(
            eq(gscSiteConnections.siteId, siteId),
            eq(gscSiteConnections.authorizationVersion, legacy.authorizationVersion),
          ),
        )
        .returning();
      if (!updated) throw new GscOAuthRevokeError();
      legacy.status = updated.status;
      legacy.authorizationVersion = updated.authorizationVersion;
      legacy.lastError = updated.lastError;
    }
    await tx
      .delete(gscSiteLinks)
      .where(and(eq(gscSiteLinks.siteId, siteId), eq(gscSiteLinks.orgId, orgId)));
    await tx.delete(gscDaily).where(eq(gscDaily.siteId, siteId));
    await tx.delete(gscTrends).where(eq(gscTrends.siteId, siteId));
    await tx.delete(gscDailyPages).where(eq(gscDailyPages.siteId, siteId));
    await tx.delete(gscDailyTotals).where(eq(gscDailyTotals.siteId, siteId));
    await tx.delete(gscDailyCountries).where(eq(gscDailyCountries.siteId, siteId));
    await tx.delete(gscDailyDevices).where(eq(gscDailyDevices.siteId, siteId));
    await tx.delete(gscDailyQueryPage).where(eq(gscDailyQueryPage.siteId, siteId));
    await tx.delete(gscDailyAiTotals).where(eq(gscDailyAiTotals.siteId, siteId));
    await tx.delete(gscDailyAiPages).where(eq(gscDailyAiPages.siteId, siteId));
    await tx.delete(gscPageTrends).where(eq(gscPageTrends.siteId, siteId));
    await tx.delete(gscSitemapSnapshots).where(eq(gscSitemapSnapshots.siteId, siteId));
    await tx.delete(gscIndexSamples).where(eq(gscIndexSamples.siteId, siteId));
    await insertTransactionalCredentialAudit(tx, {
      actor: { userId: null, email: auditActorEmail },
      auditScope: 'tenant',
      orgId,
      action: alreadyDisconnected
        ? 'gsc.site_disconnected'
        : legacy
          ? 'gsc.site_disconnect_started'
          : 'gsc.site_disconnected',
      targetType: 'gsc_site_link',
      targetId: siteId,
      siteId,
    });
    return legacy
      ? {
          legacy,
          token: alreadyDisconnected ? null : getDecryptedRefreshToken(legacy),
          staged: !alreadyDisconnected,
        }
      : { legacy: null, token: null, staged: true };
  });

  if (!staged) return { providerRevoke: 'none' as const };
  if (!staged.legacy) return { providerRevoke: 'none' as const };
  if (!staged.staged && staged.legacy.status === 'disconnected') {
    return { providerRevoke: 'already_disconnected' as const };
  }
  if (!staged.token) throw new GscOAuthRevokeError();
  let providerRevoke: GscOAuthRevokeOutcome;
  try {
    providerRevoke = await revokeGoogleOAuthToken(staged.token);
  } catch {
    const failureRecorded = await systemDb.transaction(async (tx) => {
      const [failed] = await tx
        .update(gscSiteConnections)
        .set({ status: 'revocation_failed', lastError: 'oauth_revoke_failed' })
        .where(
          and(
            eq(gscSiteConnections.siteId, siteId),
            eq(gscSiteConnections.authorizationVersion, staged.legacy.authorizationVersion),
            inArray(gscSiteConnections.status, ['disconnecting', 'revocation_failed']),
          ),
        )
        .returning({ siteId: gscSiteConnections.siteId });
      if (!failed) return false;
      await insertTransactionalCredentialAudit(tx, {
        actor: { userId: null, email: auditActorEmail },
        auditScope: 'tenant',
        orgId,
        action: 'gsc.site_revocation_failed',
        targetType: 'gsc_site_connection',
        targetId: siteId,
        siteId,
        metadata: { provider_revoke: 'failed' },
      });
      return true;
    });
    if (!failureRecorded) {
      const [current] = await systemDb
        .select({ status: gscSiteConnections.status })
        .from(gscSiteConnections)
        .where(eq(gscSiteConnections.siteId, siteId))
        .limit(1);
      if (!current) return { providerRevoke: 'already_disconnected' as const };
      if (current.status === 'disconnected')
        return { providerRevoke: 'already_disconnected' as const };
    }
    throw new GscOAuthRevokeError();
  }
  const finalized = await systemDb.transaction(async (tx) => {
    const [updated] = await tx
      .update(gscSiteConnections)
      .set({
        status: 'disconnected',
        refreshToken: null,
        ciphertextKeyId: null,
        disconnectedAt: new Date(),
        lastError: null,
        credentialVersion: sql`${gscSiteConnections.credentialVersion} + 1`,
      })
      .where(
        and(
          eq(gscSiteConnections.siteId, siteId),
          eq(gscSiteConnections.authorizationVersion, staged.legacy.authorizationVersion),
          inArray(gscSiteConnections.status, ['disconnecting', 'revocation_failed']),
        ),
      )
      .returning({ siteId: gscSiteConnections.siteId });
    if (!updated) return false;
    await insertTransactionalCredentialAudit(tx, {
      actor: { userId: null, email: auditActorEmail },
      auditScope: 'tenant',
      orgId,
      action: 'gsc.site_disconnected',
      targetType: 'gsc_site_connection',
      targetId: siteId,
      siteId,
    });
    return true;
  });
  if (!finalized) {
    const [current] = await systemDb
      .select({ status: gscSiteConnections.status })
      .from(gscSiteConnections)
      .where(eq(gscSiteConnections.siteId, siteId))
      .limit(1);
    if (!current || current.status === 'disconnected')
      return { providerRevoke: 'already_disconnected' as const };
    throw new GscOAuthRevokeError();
  }
  return { providerRevoke };
}
