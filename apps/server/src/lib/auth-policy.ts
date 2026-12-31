// Better Auth defines freshness as session age since the user last signed in.
// Destructive account operations require a newly-created Email OTP or Google
// session; routine session refreshes never extend this window.
export const AUTH_FRESH_SESSION_SECONDS = 10 * 60;

export function isSelfHostedMode(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env.ARCOPS_SELF_HOSTED?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

export type CrossSubDomainCookiePolicy = { enabled: true; domain: string } | { enabled: false };

export function resolveCrossSubDomainCookiePolicy(input: {
  baseURL?: string | null;
  authCookieDomain?: string | null;
  selfHosted?: boolean;
}): CrossSubDomainCookiePolicy {
  if (input.selfHosted) return { enabled: false };

  const domain = (input.authCookieDomain ?? '').trim().replace(/^\.+/, '').toLowerCase();
  if (!domain) return { enabled: false };

  const baseHostname =
    input.baseURL && URL.canParse(input.baseURL)
      ? new URL(input.baseURL).hostname.toLowerCase()
      : '';
  if (!baseHostname) return { enabled: false };

  if (baseHostname === domain || baseHostname.endsWith(`.${domain}`)) {
    return { enabled: true, domain };
  }
  return { enabled: false };
}

export function shouldEnforceInviteOnly(input: {
  inviteOnlyEnv?: string | null;
  selfHosted: boolean;
  hasExistingUsers: boolean;
}): boolean {
  if (input.inviteOnlyEnv?.trim() !== '1') return false;
  if (input.selfHosted && !input.hasExistingUsers) return false;
  return true;
}

export const PLATFORM_ADMIN_ORG_ID_SETTING_KEY = 'platform_admin_org_id';

export function isBootstrapFirstAdminUser(input: {
  selfHosted: boolean;
  userId: string;
  oldestUsers: ReadonlyArray<{ id: string }>;
}): boolean {
  if (!input.selfHosted || !input.userId) return false;
  return input.oldestUsers[0]?.id === input.userId;
}

export function parsePlatformAdminBaIds(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return (env.ARCOPS_PLATFORM_ADMIN_BA_IDS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

export function readExplicitPlatformAdminOrgId(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const value = env.PLATFORM_ADMIN_ORG_ID?.trim();
  return value ? value : null;
}

export function readExplicitInviteAdminOrgSlug(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const value = env.INVITE_ADMIN_ORG_SLUG?.trim().toLowerCase();
  return value ? value : null;
}

export function isReservedAdminOrgSlug(
  slug: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const reserved = readExplicitInviteAdminOrgSlug(env);
  if (!reserved) return false;
  return slug.trim().toLowerCase() === reserved;
}

const CANONICAL_ORG_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function isCanonicalOrgSlug(slug: string): boolean {
  return slug.length > 0 && slug.length <= 60 && CANONICAL_ORG_SLUG_RE.test(slug);
}

export type OrganizationSlugGuardResult =
  | { allowed: true }
  | {
      allowed: false;
      code: 'RESERVED_SLUG' | 'ORGANIZATION_SLUG_IMMUTABLE' | 'INVALID_ORG_SLUG';
      message: string;
    };

export function evaluateOrganizationSlugMutation(input: {
  action: 'create' | 'update';
  slug: unknown;
  currentSlug?: string | null;
  env?: Record<string, string | undefined>;
}): OrganizationSlugGuardResult {
  if (input.action === 'update') {
    if (input.slug === undefined) return { allowed: true };
    if (
      typeof input.slug === 'string' &&
      typeof input.currentSlug === 'string' &&
      input.slug === input.currentSlug
    ) {
      return { allowed: true };
    }
    if (typeof input.slug === 'string' && isReservedAdminOrgSlug(input.slug, input.env)) {
      return {
        allowed: false,
        code: 'RESERVED_SLUG',
        message: 'That organization slug is reserved for platform administration.',
      };
    }
    return {
      allowed: false,
      code: 'ORGANIZATION_SLUG_IMMUTABLE',
      message: 'Organization slugs cannot be modified after creation.',
    };
  }

  if (typeof input.slug !== 'string' || !isCanonicalOrgSlug(input.slug)) {
    return {
      allowed: false,
      code: 'INVALID_ORG_SLUG',
      message: 'Organization slug must be lowercase letters, digits, and single hyphens.',
    };
  }
  if (isReservedAdminOrgSlug(input.slug, input.env)) {
    return {
      allowed: false,
      code: 'RESERVED_SLUG',
      message: 'That organization slug is reserved for platform administration.',
    };
  }
  return { allowed: true };
}
