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

export function isBootstrapFirstAdminUser(input: {
  selfHosted: boolean;
  userId: string;
  oldestUsers: ReadonlyArray<{ id: string }>;
}): boolean {
  if (!input.selfHosted || !input.userId) return false;
  return input.oldestUsers[0]?.id === input.userId;
}
