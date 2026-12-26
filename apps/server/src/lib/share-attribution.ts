import { normalizeAuthReturnTo } from '@/lib/auth-routing';

export type ShareAttributionParams = {
  share_id?: string;
  share_domain?: string;
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_content?: string;
  utm_term?: string;
};

export const SHARE_ATTRIBUTION_KEYS = [
  'share_id',
  'share_domain',
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'utm_term',
] as const;

const SHARE_ATTRIBUTION_STORAGE_KEY = 'arcops.share_attribution';
const SHARE_CONVERSION_SENT_PREFIX = 'arcops.share_converted.';
const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function sanitizeShareId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return SAFE_ID_RE.test(trimmed) ? trimmed : undefined;
}

export function sanitizeShareDomain(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .trim()
    .replace(/^https?:\/\//i, '')
    .split(/[/?#]/)[0]
    ?.replace(/\.+$/, '')
    .toLowerCase();
  if (!cleaned || cleaned.length > 255 || /\s/.test(cleaned)) return undefined;
  return cleaned;
}

function sanitizeUtmValue(value: unknown, maxLength = 128): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return undefined;
  return trimmed;
}

export function extractShareAttribution(search: Record<string, unknown>): ShareAttributionParams {
  const out: ShareAttributionParams = {};
  const shareId = sanitizeShareId(search.share_id);
  const shareDomain = sanitizeShareDomain(search.share_domain);
  const utmSource = sanitizeUtmValue(search.utm_source);
  const utmMedium = sanitizeUtmValue(search.utm_medium);
  const utmCampaign = sanitizeUtmValue(search.utm_campaign);
  const utmContent = sanitizeUtmValue(search.utm_content, 255);
  const utmTerm = sanitizeUtmValue(search.utm_term);

  if (shareId) out.share_id = shareId;
  if (shareDomain) out.share_domain = shareDomain;
  if (utmSource) out.utm_source = utmSource;
  if (utmMedium) out.utm_medium = utmMedium;
  if (utmCampaign) out.utm_campaign = utmCampaign;
  if (utmContent) out.utm_content = utmContent;
  if (utmTerm) out.utm_term = utmTerm;
  return out;
}

export function extractShareAttributionFromPath(path?: string | null): ShareAttributionParams {
  const normalized = normalizeAuthReturnTo(path);
  if (!normalized) return {};
  try {
    const url = new URL(normalized, 'https://arcops.local');
    const raw: Record<string, unknown> = {};
    for (const key of SHARE_ATTRIBUTION_KEYS) {
      const value = url.searchParams.get(key);
      if (value !== null) raw[key] = value;
    }
    return extractShareAttribution(raw);
  } catch {
    return {};
  }
}

export function hasShareAttribution(attr?: ShareAttributionParams | null): boolean {
  return Boolean(attr && (attr.share_id || attr.share_domain));
}

export function mergeShareAttribution(
  primary?: ShareAttributionParams | null,
  fallback?: ShareAttributionParams | null,
): ShareAttributionParams {
  const merged: ShareAttributionParams = {};
  for (const key of SHARE_ATTRIBUTION_KEYS) {
    const val = primary?.[key] ?? fallback?.[key];
    if (val) merged[key] = val;
  }
  return merged;
}

export function buildShareReportCtaSearch(input: {
  shareUid?: string | null;
  domain?: string | null;
  website?: string | null;
  audit?: boolean;
}): ShareAttributionParams & { website?: string; audit?: true } {
  const shareId = sanitizeShareId(input.shareUid);
  const domain = sanitizeShareDomain(input.domain);
  const website = sanitizeShareDomain(input.website);
  const search: ShareAttributionParams & { website?: string; audit?: true } = {
    utm_source: 'share',
    utm_medium: 'shared_report',
  };

  if (website) search.website = website;
  if (input.audit) search.audit = true;
  if (shareId) {
    search.share_id = shareId;
    search.utm_campaign = shareId;
  }
  if (domain) {
    search.share_domain = domain;
    search.utm_content = domain;
  }
  return search;
}

/**
 * Attaches active share attribution params onto an internal auth `returnTo` path
 * without clobbering parameters already present on the destination.
 */
export function mergeShareAttributionIntoReturnTo(
  returnTo: string | undefined,
  attribution?: ShareAttributionParams | null,
): string | undefined {
  const normalized = normalizeAuthReturnTo(returnTo);
  if (!normalized || !hasShareAttribution(attribution)) return normalized;

  try {
    const url = new URL(normalized, 'https://arcops.local');
    for (const key of SHARE_ATTRIBUTION_KEYS) {
      const value = attribution?.[key];
      if (value && !url.searchParams.has(key)) {
        url.searchParams.set(key, value);
      }
    }
    return normalizeAuthReturnTo(`${url.pathname}${url.search}${url.hash}`) ?? normalized;
  } catch {
    return normalized;
  }
}

export function persistShareAttribution(attribution: ShareAttributionParams): void {
  if (typeof window === 'undefined' || !hasShareAttribution(attribution)) return;
  try {
    window.sessionStorage.setItem(SHARE_ATTRIBUTION_STORAGE_KEY, JSON.stringify(attribution));
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

export function readShareAttribution(): ShareAttributionParams {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.sessionStorage.getItem(SHARE_ATTRIBUTION_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return extractShareAttribution(parsed as Record<string, unknown>);
  } catch {
    return {};
  }
}

export function clearShareAttribution(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(SHARE_ATTRIBUTION_STORAGE_KEY);
  } catch {
    // Ignore storage quota or privacy-mode errors.
  }
}

type TrackerApi = {
  identify?: (identity: unknown, traits?: unknown) => void;
  track?: (name: string, props?: Record<string, unknown>) => void;
  q?: unknown[][];
};

function callOrQueueTracker(method: 'identify' | 'track', ...args: unknown[]): void {
  if (typeof window === 'undefined') return;
  const win = window as unknown as { ts?: TrackerApi };
  const tracker = win.ts;
  if (tracker && typeof tracker[method] === 'function') {
    (tracker[method] as (...fnArgs: unknown[]) => void)(...args);
    return;
  }
  const queued = win.ts ?? {};
  if (!Array.isArray(queued.q)) queued.q = [];
  queued.q.push([method, ...args]);
  win.ts = queued;
}

export function recordShareReportCtaClick(input: {
  cta: 'claim_and_fix' | 'audit_free' | 'view_plans' | 'powered_by';
  shareUid?: string | null;
  domain?: string | null;
  targetPath: string;
}): void {
  const attribution = buildShareReportCtaSearch({
    shareUid: input.shareUid,
    domain: input.domain,
  });
  persistShareAttribution(attribution);
  callOrQueueTracker('track', 'share_report_cta_clicked', {
    cta: input.cta,
    share_id: attribution.share_id ?? null,
    target_domain: attribution.share_domain ?? null,
    target_path: input.targetPath,
  });
}

export function recordShareReportConversion(input: {
  userId?: string | null;
  email?: string | null;
  workspaceId: string;
  workspaceSlug?: string | null;
  siteId?: number | null;
  websiteDomain?: string | null;
  createdSite?: boolean;
  attribution?: ShareAttributionParams | null;
  allowStorageFallback?: boolean;
}): boolean {
  const stored = input.allowStorageFallback === false ? {} : readShareAttribution();
  const merged = mergeShareAttribution(input.attribution, stored);
  if (!hasShareAttribution(merged)) return false;

  const dedupeKey = `${SHARE_CONVERSION_SENT_PREFIX}${merged.share_id ?? merged.share_domain}:${input.workspaceId}`;
  if (typeof window !== 'undefined') {
    try {
      if (window.sessionStorage.getItem(dedupeKey) === '1') {
        clearShareAttribution();
        return false;
      }
      window.sessionStorage.setItem(dedupeKey, '1');
    } catch {
      // Proceed best-effort even when sessionStorage is unavailable.
    }
  }

  if (input.userId) {
    callOrQueueTracker('identify', {
      user: {
        id: input.userId,
        ...(input.email ? { email: input.email } : {}),
      },
      account: { id: input.workspaceId },
    });
  } else if (input.email) {
    callOrQueueTracker('identify', input.email);
  }

  const targetDomain = sanitizeShareDomain(input.websiteDomain) ?? merged.share_domain ?? null;
  callOrQueueTracker('track', 'share_report_signup_attributed', {
    share_id: merged.share_id ?? null,
    share_domain: merged.share_domain ?? null,
    target_domain: targetDomain,
    workspace_id: input.workspaceId,
    workspace_slug: input.workspaceSlug ?? null,
    site_id: input.siteId ?? null,
    created_site: Boolean(input.createdSite),
    utm_source: merged.utm_source ?? null,
    utm_medium: merged.utm_medium ?? null,
    utm_campaign: merged.utm_campaign ?? null,
  });

  clearShareAttribution();
  return true;
}
