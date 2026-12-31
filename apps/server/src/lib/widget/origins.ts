import { parseAllowedOrigins } from '@/lib/origin';

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function isDevEnvironment(): boolean {
  return process.env.NODE_ENV !== 'production';
}

/**
 * Strictly normalize a single origin candidate for CSP frame-ancestors and
 * postMessage verification. Rejects wildcards, whitespace, semicolons, paths,
 * queries, hashes, credentials, and control characters.
 */
export function normalizeWidgetOrigin(
  raw: string,
  opts: { allowLocalhostHttp?: boolean } = {},
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === '*' || trimmed.includes('*')) return null;
  if (/[\s;,'"]/.test(trimmed) || CONTROL_CHAR_RE.test(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash) return null;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return null;

  const allowHttp = opts.allowLocalhostHttp ?? isDevEnvironment();
  if (parsed.protocol === 'https:') {
    return parsed.origin;
  }
  if (parsed.protocol === 'http:' && allowHttp && LOOPBACK_HOSTS.has(parsed.hostname)) {
    return parsed.origin;
  }
  return null;
}

export function normalizeWidgetOriginList(
  candidates: readonly unknown[],
  opts: { allowLocalhostHttp?: boolean } = {},
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of candidates) {
    if (typeof item !== 'string') continue;
    const normalized = normalizeWidgetOrigin(item, opts);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function normalizeBareDomain(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/^www\./, '');
  if (!cleaned || cleaned.includes('*') || /[\s;,'"/\\]/.test(cleaned)) return null;
  return cleaned;
}

/**
 * Resolve effective allowed parent origins in priority order:
 *   1. widget.allowed_origins_json (when non-empty)
 *   2. sites.allowed_origins (parsed via shared parseAllowedOrigins)
 *   3. https://<domain> and https://www.<domain>
 * Never emits '*' — returns [] if nothing valid can be resolved.
 */
export function resolveWidgetAllowedOrigins(input: {
  widgetAllowedOrigins?: readonly unknown[] | null;
  siteAllowedOrigins?: string | null;
  siteDomain?: string | null;
  allowLocalhostHttp?: boolean;
}): string[] {
  const opts = { allowLocalhostHttp: input.allowLocalhostHttp };

  if (Array.isArray(input.widgetAllowedOrigins) && input.widgetAllowedOrigins.length > 0) {
    return normalizeWidgetOriginList(input.widgetAllowedOrigins, opts);
  }

  const parsedSiteOrigins = parseAllowedOrigins(input.siteAllowedOrigins);
  if (parsedSiteOrigins && parsedSiteOrigins.length > 0) {
    return normalizeWidgetOriginList(parsedSiteOrigins, opts);
  }

  const bareDomain = normalizeBareDomain(input.siteDomain);
  if (!bareDomain) return [];

  return normalizeWidgetOriginList([`https://${bareDomain}`, `https://www.${bareDomain}`], opts);
}

/**
 * Build the CSP `frame-ancestors` directive value. Fails closed to `'none'`
 * whenever the resolved origin list is empty.
 */
export function buildFrameAncestorsDirective(allowedOrigins: readonly string[]): string {
  const safe = normalizeWidgetOriginList(allowedOrigins, { allowLocalhostHttp: true });
  if (safe.length === 0) return "frame-ancestors 'none'";
  return `frame-ancestors ${safe.join(' ')}`;
}

export function buildWidgetFrameCsp(allowedOrigins: readonly string[]): string {
  const frameAncestors = buildFrameAncestorsDirective(allowedOrigins);
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    frameAncestors,
  ].join('; ');
}

export function isParentOriginAllowed(
  allowedOrigins: readonly string[],
  candidateOrigin: string | null | undefined,
): boolean {
  if (!candidateOrigin) return false;
  const normalized = normalizeWidgetOrigin(candidateOrigin, { allowLocalhostHttp: true });
  if (!normalized) return false;
  return allowedOrigins.includes(normalized);
}

/**
 * Validate the `Origin` header on `POST /api/widget/guest-session`.
 * - Fails closed when `allowedOrigins` is empty or `Origin` is missing/invalid.
 * - Accepts any origin in `allowedOrigins` (direct cross-origin parent calls).
 * - Accepts the widget's own host origin for same-origin `fetch()` calls made
 *   by `/widget/frame` (which is restricted to `allowedOrigins` via CSP
 *   `frame-ancestors`). Per W3C Fetch Metadata §2.2, cross-origin iframe
 *   ancestors cause iOS WebKit (Safari & Chrome) to send
 *   `Sec-Fetch-Site: cross-site` on same-origin subresource fetches, and
 *   privacy policies may strip `Referer` to the origin root `/`.
 */
export function isWidgetGuestOriginAllowed(input: {
  allowedOrigins: readonly string[];
  originHeader: string | null | undefined;
  secFetchSite?: string | null;
  refererHeader?: string | null;
  widgetHostOrigins?: readonly string[];
  allowLocalhostHttp?: boolean;
}): boolean {
  if (input.allowedOrigins.length === 0) return false;
  if (!input.originHeader) return false;

  const allowHttp = input.allowLocalhostHttp ?? isDevEnvironment();
  const normalizedOrigin = normalizeWidgetOrigin(input.originHeader, {
    allowLocalhostHttp: allowHttp,
  });
  if (!normalizedOrigin) return false;

  if (input.allowedOrigins.includes(normalizedOrigin)) {
    return true;
  }

  const fetchSite = input.secFetchSite?.trim().toLowerCase() ?? '';
  const allowedFetchSite =
    fetchSite === '' ||
    fetchSite === 'same-origin' ||
    fetchSite === 'same-site' ||
    fetchSite === 'cross-site';
  if (allowedFetchSite && input.widgetHostOrigins && input.widgetHostOrigins.length > 0) {
    const normalizedHosts = normalizeWidgetOriginList(input.widgetHostOrigins, {
      allowLocalhostHttp: allowHttp,
    });
    if (normalizedHosts.includes(normalizedOrigin)) {
      if (input.refererHeader) {
        try {
          const refUrl = new URL(input.refererHeader);
          if (
            refUrl.origin !== normalizedOrigin ||
            (refUrl.pathname !== '/widget/frame' && refUrl.pathname !== '/')
          ) {
            return false;
          }
        } catch {
          return false;
        }
      }
      return true;
    }
  }

  return false;
}
