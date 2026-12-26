import { sql, type SQL } from 'drizzle-orm';

export const BOUNCE_REFERRER_EXACT_HOSTS = [
  'accounts.google.com',
  'appleid.apple.com',
  'github.com',
  'checkout.stripe.com',
  'pay.google.com',
  'app.oxapay.com',
  'checkout.paygate.to',
  'waffo.com',
  'boomfi.xyz',
] as const;

export const BOUNCE_REFERRER_SUFFIXES = [
  '.waffo.com',
  '.boomfi.xyz',
  '.oxapay.com',
  '.paygate.to',
] as const;

export function normalizeHostname(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  let value = raw.trim().toLowerCase();
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) {
    try {
      value = new URL(value).hostname.toLowerCase();
    } catch {
      return null;
    }
  }
  value = value.replace(/\/.*$/, '').replace(/:\d+$/, '').replace(/\.+$/, '');
  return value || null;
}

function stripWww(host: string): string {
  return host.startsWith('www.') ? host.slice(4) : host;
}

export function collectSiteSelfHosts(input: {
  domain?: string | null;
  allowedOrigins?: readonly string[] | null;
}): string[] {
  const hosts = new Set<string>();
  const primary = normalizeHostname(input.domain);
  if (primary) {
    const bare = stripWww(primary);
    hosts.add(bare);
    hosts.add(`www.${bare}`);
  }
  for (const origin of input.allowedOrigins ?? []) {
    const h = normalizeHostname(origin);
    if (!h) continue;
    const bare = stripWww(h);
    hosts.add(h);
    hosts.add(bare);
    hosts.add(`www.${bare}`);
  }
  return [...hosts];
}

export function isBounceReferrerHost(host: string | null | undefined): boolean {
  const normalized = normalizeHostname(host);
  if (!normalized) return false;
  if ((BOUNCE_REFERRER_EXACT_HOSTS as readonly string[]).includes(normalized)) {
    return true;
  }
  for (const suffix of BOUNCE_REFERRER_SUFFIXES) {
    if (normalized.endsWith(suffix)) return true;
  }
  return false;
}

export function isSelfReferrerHost(
  host: string | null | undefined,
  site: { domain?: string | null; allowedOrigins?: readonly string[] | null },
): boolean {
  const normalized = normalizeHostname(host);
  if (!normalized) return false;
  const selfHosts = collectSiteSelfHosts(site);
  return selfHosts.includes(normalized);
}

export function isPollutedReferrerHost(
  host: string | null | undefined,
  site: { domain?: string | null; allowedOrigins?: readonly string[] | null },
): boolean {
  return isSelfReferrerHost(host, site) || isBounceReferrerHost(host);
}

export function sanitizeReferrer(
  rawReferrer: string | null | undefined,
  site: { domain?: string | null; allowedOrigins?: readonly string[] | null },
): { referrer: string | null; referrerDomain: string | null } {
  if (!rawReferrer || typeof rawReferrer !== 'string') {
    return { referrer: null, referrerDomain: null };
  }
  const trimmed = rawReferrer.trim();
  if (!trimmed) return { referrer: null, referrerDomain: null };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { referrer: null, referrerDomain: null };
  }
  const host = normalizeHostname(parsed.hostname);
  if (!host || isPollutedReferrerHost(host, site)) {
    return { referrer: null, referrerDomain: null };
  }
  return { referrer: trimmed, referrerDomain: host };
}

/**
 * Builds a parameterized SQL boolean expression that evaluates to TRUE when
 * `columnSql` holds a polluted self-referral or OAuth/payment bounce host.
 */
export function buildPollutedReferrerConditionSql(
  columnSql: SQL,
  site: { domain?: string | null; allowedOrigins?: readonly string[] | null },
): SQL {
  const exactHosts = [...new Set([...BOUNCE_REFERRER_EXACT_HOSTS, ...collectSiteSelfHosts(site)])];
  const hostLiterals = exactHosts.map((h) => sql`${h}`);
  const inClause =
    hostLiterals.length > 0
      ? sql`LOWER(${columnSql}) IN (${sql.join(hostLiterals, sql`, `)})`
      : sql`FALSE`;
  const suffixClauses = BOUNCE_REFERRER_SUFFIXES.map(
    (suffix) => sql`LOWER(${columnSql}) LIKE ${`%${suffix}`}`,
  );
  return sql`(${sql.join([inClause, ...suffixClauses], sql` OR `)})`;
}

/**
 * Wraps a `referrer_domain` column so polluted self/bounce referrers collapse
 * to NULL cleanly at query time (allowing COALESCE to fall back to 'Direct').
 */
export function cleanReferrerDomainExprSql(
  columnSql: SQL,
  site: { domain?: string | null; allowedOrigins?: readonly string[] | null },
): SQL {
  const isPolluted = buildPollutedReferrerConditionSql(columnSql, site);
  return sql`CASE WHEN ${columnSql} IS NULL OR ${columnSql} = '' OR ${isPolluted} THEN NULL ELSE ${columnSql} END`;
}
