import { betterAuth, type BetterAuthOptions } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { drizzleAdapter } from '@better-auth/drizzle-adapter';
import { emailOTP, organization } from 'better-auth/plugins';
import { apiKey } from '@better-auth/api-key';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import * as schema from '@/db/schema';
import { legacyUserMap } from '@/db/schema';
import type { Scope } from './api-tokens';
import { isInviteAdmin, provisionOrgForInvitation } from '@/lib/invite-provisioning';
import { namespacedInviteOnly } from '@/lib/invite-only-plugin';
import { organizationAccessControl, organizationRoles } from '@/lib/org-access';
import {
  inviteOAuthShimAfterMiddleware,
  inviteOAuthShimDatabaseHooks,
  inviteSignupBeforeMiddleware,
} from '@/lib/invite-oauth-shim';
import { INVITE_REGISTER_PATH } from '@/lib/invite-register-path';
import { sendAuthVerificationCode, sendOrganizationInvitation } from '@/lib/auth-email';
import { assertAllowedNewUserEmail, assertAllowedOtpEmail } from '@/lib/disposable-email';
import {
  AUTH_FRESH_SESSION_SECONDS,
  evaluateOrganizationSlugMutation,
  isBootstrapFirstAdminUser,
  isSelfHostedMode,
  resolveCrossSubDomainCookiePolicy,
  shouldEnforceInviteOnly,
} from '@/lib/auth-policy';
import { withSelfSignupReport } from '@/lib/growth/self-signup';
import { buildSessionHintSetCookie } from '@/server/html-cache';

// §2.3 / §1.3: the `read < write < send` scope ladder is encoded in the apikey
// `permissions` column as Better Auth Statements on a single `arcops` resource.
// Version difference vs §2.3 pseudocode: @better-auth/api-key 1.6.23 has no
// `scopes` registry option — permissions are free-form Statements validated at
// verify time. The three tiers are declared here as constants; S7's
// apiKeyScope() adapter maps them back onto the Scope ladder.
export const API_KEY_SCOPES = {
  read: { arcops: ['read'] },
  write: { arcops: ['read', 'write'] },
  send: { arcops: ['read', 'write', 'send'] },
} as const;

// Register a social provider only when BOTH of its env credentials are present,
// so credential-less environments (local, CI, prod before the OAuth ticket
// lands) start cleanly with zero providers mounted, and a prod that only
// configures Google never exposes GitHub.
function buildSocialProviders(): NonNullable<BetterAuthOptions['socialProviders']> {
  const providers: NonNullable<BetterAuthOptions['socialProviders']> = {};
  const googleCid = process.env.GOOGLE_OAUTH_CID;
  const googleSecret = process.env.GOOGLE_OAUTH_SECRET;
  if (googleCid && googleSecret) {
    providers.google = { clientId: googleCid, clientSecret: googleSecret };
  }
  // Classic OAuth App (separate from the Arcops GitHub App used for
  // installations): login identity and installation grants stay independent,
  // and the OAuth App carries the read:user + user:email scopes the App
  // cannot express. Sign-up gating is provider-agnostic — the invite shim
  // keys off /callback/* and newSession, so GitHub inherits it unchanged.
  const githubCid = process.env.GITHUB_OAUTH_CID;
  const githubSecret = process.env.GITHUB_OAUTH_SECRET;
  if (githubCid && githubSecret) {
    // `repo` (not just read:user/user:email) so onboarding can list the
    // user's private repositories and pre-match the website's repo before
    // the App installation exists. Classic OAuth has no read-only-private
    // granularity; the token is never used for writes — all writes go
    // through the GitHub App installation path.
    providers.github = { clientId: githubCid, clientSecret: githubSecret, scope: ['repo'] };
  }
  return providers;
}

const BOOTSTRAP_MARK_TTL_MS = 5 * 60 * 1000;
const bootstrapUserIds = new Map<string, number>();

function markBootstrapUser(userId: string): void {
  const now = Date.now();
  for (const [id, at] of bootstrapUserIds) {
    if (now - at > BOOTSTRAP_MARK_TTL_MS) bootstrapUserIds.delete(id);
  }
  bootstrapUserIds.set(userId, now);
}

async function hasExistingUsers(): Promise<boolean> {
  const rows = await db.select({ id: schema.user.id }).from(schema.user).limit(1);
  return rows.length > 0;
}

async function hasExistingUserByEmail(normalizedEmail: string): Promise<boolean> {
  const rows = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(sql`lower(${schema.user.email}) = ${normalizedEmail}`)
    .limit(1);
  return rows.length > 0;
}

async function isFirstSelfHostedUser(userId: string): Promise<boolean> {
  if (!isSelfHostedMode()) return false;
  const rows = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .orderBy(asc(schema.user.createdAt), asc(schema.user.id))
    .limit(1);
  return isBootstrapFirstAdminUser({
    selfHosted: true,
    userId,
    oldestUsers: rows,
  });
}

async function isInviteOnlyActive(): Promise<boolean> {
  const inviteOnlyEnv = process.env.INVITE_ONLY;
  const selfHosted = isSelfHostedMode();
  if (!selfHosted) {
    return shouldEnforceInviteOnly({
      inviteOnlyEnv,
      selfHosted: false,
      hasExistingUsers: true,
    });
  }
  if (inviteOnlyEnv?.trim() !== '1') return false;
  return shouldEnforceInviteOnly({
    inviteOnlyEnv,
    selfHosted: true,
    hasExistingUsers: await hasExistingUsers(),
  });
}

export function enforceOrganizationSlugMutation(
  action: 'create' | 'update',
  slug: unknown,
  options: {
    currentSlug?: string | null;
    env?: Record<string, string | undefined>;
  } = {},
): void {
  const verdict = evaluateOrganizationSlugMutation({
    action,
    slug,
    currentSlug: options.currentSlug,
    env: options.env,
  });
  if (!verdict.allowed) {
    throw new APIError(verdict.code === 'INVALID_ORG_SLUG' ? 'BAD_REQUEST' : 'FORBIDDEN', {
      code: verdict.code,
      message: verdict.message,
    });
  }
}

function createAuth() {
  const selfHosted = isSelfHostedMode();
  const baseURL =
    process.env.BETTER_AUTH_URL || (selfHosted ? 'http://localhost:8080' : undefined)!;
  const crossSubDomainCookies = resolveCrossSubDomainCookiePolicy({
    baseURL,
    authCookieDomain: process.env.AUTH_COOKIE_DOMAIN,
    selfHosted,
  });

  const bootstrapAwareBeforeMiddleware = createAuthMiddleware(async (ctx) => {
    if (
      (ctx.path === '/email-otp/send-verification-otp' || ctx.path === '/sign-in/email-otp') &&
      typeof ctx.body?.email === 'string'
    ) {
      await assertAllowedOtpEmail(ctx.body.email, hasExistingUserByEmail);
    }
    if (!(await isInviteOnlyActive())) return;
    await (inviteSignupBeforeMiddleware as (c: typeof ctx) => Promise<unknown>)(ctx);
  });

  const bootstrapAwareAfterMiddleware = createAuthMiddleware(async (ctx) => {
    const userId = ctx.context.newSession?.user?.id;
    if (userId) {
      ctx.setHeader(
        'set-cookie',
        buildSessionHintSetCookie({ present: true, requestUrl: baseURL }),
      );
    } else if (ctx.path === '/sign-out' || ctx.path?.endsWith('/sign-out')) {
      ctx.setHeader(
        'set-cookie',
        buildSessionHintSetCookie({ present: false, requestUrl: baseURL }),
      );
    }
    if (userId && (bootstrapUserIds.delete(userId) || (await isFirstSelfHostedUser(userId)))) {
      return;
    }
    await (inviteOAuthShimAfterMiddleware as (c: typeof ctx) => Promise<unknown>)(ctx);
  });

  const bootstrapAwareDatabaseHooks: BetterAuthOptions['databaseHooks'] = {
    ...inviteOAuthShimDatabaseHooks,
    user: {
      ...inviteOAuthShimDatabaseHooks?.user,
      create: {
        ...inviteOAuthShimDatabaseHooks?.user?.create,
        before: async (user, ctx) => {
          assertAllowedNewUserEmail(user.email);
          return inviteOAuthShimDatabaseHooks?.user?.create?.before?.(user, ctx);
        },
        after: async (user, ctx) => {
          if (await isFirstSelfHostedUser(user.id)) {
            markBootstrapUser(user.id);
            return;
          }
          await inviteOAuthShimDatabaseHooks?.user?.create?.after?.(user, ctx);
        },
      },
    },
  };

  return betterAuth({
    baseURL,
    secret: process.env.BETTER_AUTH_SECRET!,
    database: drizzleAdapter(db, { provider: 'pg', schema }),
    session: { freshAge: AUTH_FRESH_SESSION_SECONDS },
    // Password sign-up remains permanently disabled so public registration
    // stays passwordless (Email OTP / OAuth) and invite-only cannot be bypassed.
    // Password sign-in is enabled strictly for pre-provisioned credential
    // accounts (e.g., marketplace reviewers).
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
    },
    // Cookies are scoped to the host, not the port: any other better-auth app
    // on localhost (e.g. ExampleApp on :5173) shares the default
    // `better-auth.session_token` name and invalidates this session on its own
    // auth checks. A dedicated prefix keeps the Arcops session isolated.
    socialProviders: buildSocialProviders(),
    account: {
      accountLinking: {
        enabled: true,
        trustedProviders: ['google', 'github'],
      },
    },
    plugins: [
      emailOTP({
        expiresIn: 600,
        otpLength: 6,
        storeOTP: 'hashed',
        allowedAttempts: 5,
        rateLimit: { window: 60, max: 3 },
        sendVerificationOTP: async ({ email, otp, type }) => {
          await assertAllowedOtpEmail(email, hasExistingUserByEmail);
          if (type !== 'sign-in') return;
          await sendAuthVerificationCode({ email, otp, expiresInMinutes: 10 });
        },
      }),
      organization({
        allowUserToCreateOrganization: false,
        disableOrganizationDeletion: true,
        // Supplying any custom roles replaces the permission lookup table, so
        // owner must be included explicitly alongside admin and member.
        ac: organizationAccessControl,
        roles: organizationRoles,
        invitationExpiresIn: 60 * 60 * 24 * 7,
        sendInvitationEmail: async ({ id, email, role, organization, inviter }) => {
          await sendOrganizationInvitation({
            email,
            invitationId: id,
            organizationName: organization.name,
            inviterName: inviter.user.name || inviter.user.email,
            role,
          });
        },
        organizationHooks: {
          beforeCreateOrganization: async ({ organization }) => {
            enforceOrganizationSlugMutation('create', organization.slug);
          },
          beforeUpdateOrganization: async ({ organization, member }) => {
            if (organization.metadata !== undefined) {
              throw new APIError('FORBIDDEN', {
                code: 'ORGANIZATION_METADATA_IMMUTABLE',
                message: 'Organization metadata cannot be modified directly.',
              });
            }
            if (organization.slug === undefined) return;
            const rows = await db
              .select({ slug: schema.organization.slug })
              .from(schema.organization)
              .where(eq(schema.organization.id, member.organizationId))
              .limit(1);
            enforceOrganizationSlugMutation('update', organization.slug, {
              currentSlug: rows[0]?.slug ?? null,
            });
          },
          afterRemoveMember: async ({ member, organization }) => {
            await revokeMemberPersonalRuntimeKeys(organization.id, member.userId);
          },
        },
      }),
      // S5 mounts the plugin with the §2.3 scope tiers (API_KEY_SCOPES). Keys
      // created from the client default to the read tier; the plugin rejects
      // client-passed `permissions` as SERVER_ONLY_PROPERTY, so write/send
      // elevation is only possible via server-side createApiKey (S7).
      apiKey({
        enableMetadata: true,
        references: 'organization',
        permissions: { defaultPermissions: API_KEY_SCOPES.read },
        // Arcops owns API traffic limits at the org boundary in
        // withAuthOrToken. Better Auth otherwise defaults every key to only
        // 10 verifications per 24 hours, which is unusable for agent traffic.
        rateLimit: { enabled: false },
      }),
      // INV-1 (KEH-178): invitation CRUD/config/validation stays provided by
      // the plugin. Password sign-up is disabled (`disableSignUp: true`) while
      // password sign-in is allowed only for pre-provisioned credential
      // accounts (e.g., store reviewers); our shim gates both Email OTP and
      // OAuth new-user creation, atomically consumes the code, and provisions
      // org + owner membership. Returning users never need a code.
      // The plugin's oauthCallbacks interception remains disabled because it
      // cannot distinguish sign-in from sign-up on Better Auth 1.6.23.
      // Pinned to exact 1.0.0 (T2 vendor pin); audit notes ship with the PR.
      namespacedInviteOnly({
        enabled: () => isInviteOnlyActive(),
        registerPath: INVITE_REGISTER_PATH,
        isAdmin: (user) => isInviteAdmin(user),
        // Password signup is disabled by Better Auth itself (`disableSignUp: true`),
        // while password sign-in stays available for provisioned accounts. Point the
        // plugin's legacy email/password interception at an unreachable
        // sentinel so /sign-up/email always reports the canonical disabled
        // error, even while INVITE_ONLY is enabled. Our shim gates Email OTP.
        protectedPaths: {
          emailSignup: '/invite-only/password-signup-disabled',
          oauthCallbacks: false,
        },
        onInvitationUsed: async ({ invitation, user }) => {
          await provisionOrgForInvitation({ invitation, user });
        },
      }),
    ],
    hooks: {
      before: bootstrapAwareBeforeMiddleware,
      after: bootstrapAwareAfterMiddleware,
    },
    databaseHooks: withSelfSignupReport(bootstrapAwareDatabaseHooks),
    // Align with arco-front: UUID primary keys instead of the default cuid2.
    // cookiePrefix: cookies are scoped to the host, not the port — any other
    // better-auth app on localhost (e.g. ExampleApp on :5173) shares the default
    // `better-auth.session_token` name and invalidates this session on its own
    // auth checks. A dedicated prefix keeps the Arcops session isolated.
    advanced: {
      cookiePrefix: 'arcops',
      crossSubDomainCookies,
      database: { generateId: () => crypto.randomUUID() },
    },
  });
}

type AuthInstance = ReturnType<typeof createAuth>;

// Lazy singleton so missing runtime env vars don't crash the build / route
// discovery. The instance is created on the first request that needs it.
let instance: AuthInstance | undefined;

export const auth = new Proxy({} as AuthInstance, {
  get(_, prop) {
    if (!instance) {
      instance = createAuth();
    }
    return (instance as Record<string | symbol, unknown>)[prop];
  },
});

// M3 identity bridge (§1.2.1): resolve the Better Auth user id for a legacy
// `users.id` (int). The S7 api-key issuance route authenticates via the
// existing CF Access browser path (withAuth), which yields the legacy int id;
// `auth.api.createApiKey` (references: 'organization') needs the BA user id for
// `checkOrgApiKeyPermission` to verify org membership. Returns null when the
// legacy user has no M3 mapping (not yet migrated) - callers fail-closed.
export async function legacyUserMapToBa(legacyUserId: number): Promise<string | null> {
  const rows = await db
    .select({ betterAuthUserId: legacyUserMap.betterAuthUserId })
    .from(legacyUserMap)
    .where(eq(legacyUserMap.legacyUserId, legacyUserId))
    .limit(1);
  return rows[0]?.betterAuthUserId ?? null;
}

export async function baUserMapToLegacy(betterAuthUserId: string): Promise<number | null> {
  const rows = await db
    .select({ legacyUserId: legacyUserMap.legacyUserId })
    .from(legacyUserMap)
    .where(eq(legacyUserMap.betterAuthUserId, betterAuthUserId))
    .limit(1);
  return rows[0]?.legacyUserId ?? null;
}

// ── KEH-172: BA-session API-key issuance/management helpers ─────────────────
//
// The issuance + management routes (/api/auth/api-keys**) authenticate with a
// Better Auth browser session (not CF Access / ts_), because arcops.cc is not
// behind CF Access and the BA session cookie is what a logged-in user holds.
// These helpers resolve the session user's org membership + role from the
// `member` table, enforce the scope ceiling, and list/revoke org-scoped keys.
// Minting itself goes through auth.api.createApiKey (which, with the
// apiKey:create grant above, re-verifies org membership server-side).

// Role -> max grantable scope. Encodes "scope grant <= requester's own
// permissions": owner/admin may mint up to `send`; a plain member up to `read`.
// `send` is never implicit - it requires an explicit request AND owner/admin.
export function scopeCeilingForRole(role: string | null | undefined): Scope {
  if (role === 'owner' || role === 'admin') return 'send';
  return 'read';
}

// Resolve the org membership for a BA user. If `orgId` is given, verify the
// user is a member of THAT org (returns the role, or null if not a member).
// If not given, require exactly one membership (mirrors the legacy_token_org
// fail-closed exactly-one rule) - zero or multiple is null. Org is never
// inferred from anywhere but the member table.
export async function resolveBaUserOrgMembership(
  baUserId: string,
  orgId?: string | null,
): Promise<{ orgId: string; role: string } | null> {
  if (orgId) {
    const rows = await db
      .select({ organizationId: schema.member.organizationId, role: schema.member.role })
      .from(schema.member)
      .where(and(eq(schema.member.userId, baUserId), eq(schema.member.organizationId, orgId)))
      .limit(1);
    if (rows.length === 0) return null;
    return { orgId: rows[0].organizationId, role: rows[0].role };
  }
  const rows = await db
    .select({ organizationId: schema.member.organizationId, role: schema.member.role })
    .from(schema.member)
    .where(eq(schema.member.userId, baUserId));
  if (rows.length !== 1) return null; // zero or multiple -> fail-closed
  return { orgId: rows[0].organizationId, role: rows[0].role };
}

// List this org's BA api-keys (org-scoped via reference_id). permissions /
// metadata are JSON text; the route parses them for the response. The hashed
// `key` column is deliberately NOT selected - plaintext was shown once at mint
// time and is never retrievable again.
export async function listOrgApiKeys(orgId: string) {
  return db
    .select({
      id: schema.apikey.id,
      name: schema.apikey.name,
      prefix: schema.apikey.prefix,
      start: schema.apikey.start,
      enabled: schema.apikey.enabled,
      expiresAt: schema.apikey.expiresAt,
      createdAt: schema.apikey.createdAt,
      updatedAt: schema.apikey.updatedAt,
      lastRequest: schema.apikey.lastRequest,
      requestCount: schema.apikey.requestCount,
      permissions: schema.apikey.permissions,
      metadata: schema.apikey.metadata,
    })
    .from(schema.apikey)
    .where(eq(schema.apikey.referenceId, orgId))
    .orderBy(schema.apikey.createdAt);
}

// Revoke (disable) a BA api-key. Org-scoped: only a key whose reference_id
// matches this org is touched, so a caller can never disable another org's key.
// Returns true if a row was disabled, false if the key wasn't found in this org
// (or was already disabled - the UPDATE matches either way, but returning()
// yields the row so the caller reports success deterministically).
export async function revokeOrgApiKey(orgId: string, keyId: string): Promise<boolean> {
  const result = await db
    .update(schema.apikey)
    .set({ enabled: false, updatedAt: new Date() })
    .where(and(eq(schema.apikey.id, keyId), eq(schema.apikey.referenceId, orgId)))
    .returning({ id: schema.apikey.id });
  return result.length > 0;
}

function parseJsonRecord(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

export async function revokeMemberPersonalRuntimeKeys(
  orgId: string,
  baUserId: string,
): Promise<number> {
  const targetUserId = baUserId.trim();
  if (!orgId || !targetUserId) return 0;

  const rows = await db
    .select({
      id: schema.apikey.id,
      permissions: schema.apikey.permissions,
      metadata: schema.apikey.metadata,
    })
    .from(schema.apikey)
    .where(and(eq(schema.apikey.referenceId, orgId), eq(schema.apikey.enabled, true)));

  const matchingIds: string[] = [];
  for (const row of rows) {
    const perms = parseJsonRecord(row.permissions);
    const actions = Array.isArray(perms?.arcops) ? perms.arcops : null;
    if (!actions || !actions.includes('agent_runtime')) continue;

    const meta = parseJsonRecord(row.metadata);
    const createdBy = typeof meta?.createdByUserId === 'string' ? meta.createdByUserId.trim() : '';
    if (createdBy === targetUserId) {
      matchingIds.push(row.id);
    }
  }

  if (matchingIds.length === 0) return 0;

  const updated = await db
    .update(schema.apikey)
    .set({ enabled: false, updatedAt: new Date() })
    .where(and(eq(schema.apikey.referenceId, orgId), inArray(schema.apikey.id, matchingIds)))
    .returning({ id: schema.apikey.id });
  return updated.length;
}
