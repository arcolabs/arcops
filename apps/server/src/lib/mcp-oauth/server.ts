import { hkdfSync } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import { member, organization, user } from '@/db/schema';
import { rateLimit } from '@/lib/rate-limit';
import { signJwtRs256 } from './jwt';

async function getSystemDb() {
  return (await import('@/lib/db/tenant')).systemDb;
}

async function getAuthModule() {
  return import('@/lib/auth');
}
import { createPostgresMcpOAuthRepository } from './pg-repo';
import { createMcpOAuthRouter, renderArcopsConsentPage } from './router';
import { getOrCreateMcpOidcSigningKey, listMcpOidcPublicKeys } from './signing-keys';
import {
  MCP_CONNECTOR_PATH,
  MCP_OAUTH_SCOPES,
  type McpOAuthOidcConfig,
  type McpOAuthRateLimiter,
  type McpOAuthResolution,
  type McpOAuthRouter,
  type McpOAuthUserOrg,
} from './types';

function requestIp(request: Request): string {
  return (
    request.headers.get('cf-connecting-ip')?.trim() ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

export function resolveMcpOAuthOrigin(
  request?: Request,
  env: Record<string, string | undefined> = process.env,
): string {
  const configured = env.BETTER_AUTH_URL?.trim();
  if (configured) {
    return new URL(configured).origin;
  }
  if (request) {
    const forwardedHost = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
    const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
    if (forwardedHost && (forwardedProto === 'https' || forwardedProto === 'http')) {
      return new URL(`${forwardedProto}://${forwardedHost}`).origin;
    }
    return new URL(request.url).origin;
  }
  return 'http://localhost:8080';
}

/**
 * Re-encode `/oauth/authorize?...` cleanly for `/login?returnTo=...`
 * (compatible with `normalizeAuthReturnTo` in `src/lib/auth-routing.ts`).
 */
export function buildOAuthLoginReturnTo(authorizeUrl: URL): string {
  const strict = (value: string) =>
    encodeURIComponent(value).replace(
      /[!'()*~]/g,
      (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
    );
  const query = [...authorizeUrl.searchParams.entries()]
    .map(([k, v]) => `${strict(k)}=${strict(v)}`)
    .join('&');
  return `/oauth/authorize${query ? `?${query}` : ''}`;
}

async function listUserOrgs(userId: string): Promise<McpOAuthUserOrg[]> {
  const systemDb = await getSystemDb();
  const rows = await systemDb
    .select({
      orgId: organization.id,
      name: organization.name,
      slug: organization.slug,
      role: member.role,
    })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(eq(member.userId, userId))
    .orderBy(asc(organization.createdAt), asc(organization.id));
  return rows;
}

async function resolveOrgRole(userId: string, orgId: string): Promise<string | null> {
  const { resolveBaUserOrgMembership } = await getAuthModule();
  const found = await resolveBaUserOrgMembership(userId, orgId);
  return found?.role ?? null;
}

async function verifyOrgMembership(userId: string, orgId: string): Promise<boolean> {
  return (await resolveOrgRole(userId, orgId)) !== null;
}

async function getOidcUserClaims(
  userId: string,
  scopes: string[],
): Promise<Record<string, unknown> | null> {
  const wantsEmail = scopes.includes('email');
  const wantsProfile = scopes.includes('profile');
  if (!wantsEmail && !wantsProfile) return {};

  const systemDb = await getSystemDb();
  const [row] = await systemDb
    .select({
      email: user.email,
      emailVerified: user.emailVerified,
      name: user.name,
    })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  if (!row) return null;

  const claims: Record<string, unknown> = {};
  if (wantsEmail) {
    claims.email = row.email;
    claims.email_verified = row.emailVerified === true;
  }
  if (wantsProfile && row.name) {
    claims.name = row.name;
  }
  return claims;
}

async function resolveUserMeta(
  userId: string,
): Promise<{ legacyUserId: number | null; email: string | null }> {
  const [{ baUserMapToLegacy }, systemDb] = await Promise.all([getAuthModule(), getSystemDb()]);
  const [legacyUserId, userRows] = await Promise.all([
    baUserMapToLegacy(userId),
    systemDb.select({ email: user.email }).from(user).where(eq(user.id, userId)).limit(1),
  ]);
  return {
    legacyUserId,
    email: userRows[0]?.email ?? null,
  };
}

function createOidcConfig(): McpOAuthOidcConfig {
  return {
    signingAlg: 'RS256',
    getJwks: async () => {
      await getOrCreateMcpOidcSigningKey();
      return { keys: await listMcpOidcPublicKeys() };
    },
    signIdToken: async (claims) => signJwtRs256(claims, await getOrCreateMcpOidcSigningKey()),
    getUserClaims: getOidcUserClaims,
  };
}

function createMcpOAuthRateLimiter(): McpOAuthRateLimiter {
  const limits: Record<'register' | 'token' | 'authorize', number> = {
    register: 20,
    token: 120,
    authorize: 60,
  };
  return {
    check(bucket, request) {
      const ip = requestIp(request);
      return rateLimit(`mcp-oauth:${bucket}:${ip}`, {
        limit: limits[bucket],
        windowMs: 60_000,
      }).allowed;
    },
  };
}

const routerCache = new Map<string, McpOAuthRouter>();
const sharedRepo = createPostgresMcpOAuthRepository();
const sharedRateLimiter = createMcpOAuthRateLimiter();
const sharedOidc = createOidcConfig();

export function getMcpOAuthRouter(issuerOrigin?: string): McpOAuthRouter {
  const issuer = issuerOrigin ? new URL(issuerOrigin).origin : resolveMcpOAuthOrigin();
  const cached = routerCache.get(issuer);
  if (cached) return cached;

  const authSecret = process.env.BETTER_AUTH_SECRET?.trim() ?? '';
  const freshnessSecret =
    authSecret.length >= 32
      ? Buffer.from(
          hkdfSync('sha256', authSecret, 'arcops-mcp-oauth', 'auth-after-v1', 32),
        ).toString('base64url')
      : undefined;

  const router = createMcpOAuthRouter({
    repository: sharedRepo,
    issuerUrl: issuer,
    resourceUrl: `${issuer}${MCP_CONNECTOR_PATH}`,
    resourceName: 'Arcops',
    scopesSupported: MCP_OAUTH_SCOPES,
    defaultScope: MCP_OAUTH_SCOPES.join(' '),
    consentMode: 'prompt',
    authenticateUser: async (request) => {
      const { auth } = await getAuthModule();
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session?.user) return null;
      return {
        userId: session.user.id,
        email: session.user.email,
        name: session.user.name,
        activeOrgId:
          (session.session as { activeOrganizationId?: string | null }).activeOrganizationId ??
          null,
        authTime: new Date(session.session.createdAt),
      };
    },
    listUserOrgs,
    verifyOrgMembership,
    resolveOrgRole,
    onUnauthenticated: (_request, authorizeUrl, opts) => {
      const reauthPart = opts?.reauth ? '&reauth=1' : '';
      return new Response(null, {
        status: 302,
        headers: {
          location: `${issuer}/login?returnTo=${encodeURIComponent(buildOAuthLoginReturnTo(authorizeUrl))}${reauthPart}`,
          'cache-control': 'no-store',
        },
      });
    },
    onNoWorkspace: (_request, authorizeUrl) =>
      new Response(null, {
        status: 302,
        headers: {
          location: `${issuer}/onboarding?returnTo=${encodeURIComponent(buildOAuthLoginReturnTo(authorizeUrl))}`,
          'cache-control': 'no-store',
        },
      }),
    renderConsentPage: renderArcopsConsentPage,
    rateLimiter: sharedRateLimiter,
    cors: true,
    authorizationResponseIss: true,
    freshnessSecret,
    resourceIndicators: [`${issuer}${MCP_CONNECTOR_PATH}`],
    alwaysGrantedScopes: ['arcops:read'],
    oidc: sharedOidc,
    enforceSameOriginConsent: true,
  });

  if (routerCache.size >= 8) {
    routerCache.clear();
  }
  routerCache.set(issuer, router);
  return router;
}

export async function handleMcpOAuthRequest(request: Request): Promise<Response> {
  const origin = resolveMcpOAuthOrigin(request);
  return getMcpOAuthRouter(origin).handleRequest(request);
}

/**
 * Verifies an OAuth 2.1 Bearer access token on `/api/mcp/connector`.
 * Enforces SHA-256 lookup, expiry, revocation, RFC 8707 audience match,
 * live org membership, and optional required scopes.
 */
export async function resolveMcpOAuthToken(
  request: Request,
  opts?: { requiredScopes?: readonly string[]; expectedResource?: string },
): Promise<McpOAuthResolution> {
  const origin = resolveMcpOAuthOrigin(request);
  return getMcpOAuthRouter(origin).verifyAccessToken(request, {
    requiredScopes: opts?.requiredScopes ?? ['arcops:read'],
    expectedResource: opts?.expectedResource ?? `${origin}${MCP_CONNECTOR_PATH}`,
    resolveUserMeta,
  });
}
