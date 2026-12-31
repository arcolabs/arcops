import { definePlugin } from 'nitro';
import { isSelfHostedMode, resolveCrossSubDomainCookiePolicy } from '@/lib/auth-policy';

export const SESSION_HINT_COOKIE_NAME = 'arcops_logged_in';
const SESSION_HINT_MAX_AGE_SECONDS = 60 * 60 * 24 * 7;

const PUBLIC_EXACT_HTML_PATHS = new Set([
  '/',
  '/pricing',
  '/mcp',
  '/terms',
  '/terms-of-service',
  '/privacy-policy',
  '/data-processing-addendum',
]);

const PUBLIC_HTML_PREFIXES = ['/docs'] as const;

const PRIVATE_PATH_PREFIXES = [
  '/api',
  '/s',
  '/w',
  '/widget',
  '/overview',
  '/onboarding',
  '/login',
  '/auth',
  '/select-workspace',
  '/accept-invitation',
  '/preview',
  '/healthz',
] as const;

function matchesPathPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

export function isPublicCacheableHtmlPath(pathname: string): boolean {
  const normalized =
    pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  for (const priv of PRIVATE_PATH_PREFIXES) {
    if (matchesPathPrefix(normalized, priv)) return false;
  }
  if (PUBLIC_EXACT_HTML_PATHS.has(normalized)) return true;
  for (const pub of PUBLIC_HTML_PREFIXES) {
    if (matchesPathPrefix(normalized, pub)) return true;
  }
  return false;
}

export function requestHasAuthCookie(cookieHeader: string | null | undefined): boolean {
  if (!cookieHeader) return false;
  return /(?:^|;\s*)(?:__Secure-)?(?:arcops|better-auth)\.session_token=/.test(cookieHeader);
}

export function requestHasSessionHintCookie(cookieHeader: string | null | undefined): boolean {
  if (!cookieHeader) return false;
  return new RegExp(`(?:^|;\\s*)${SESSION_HINT_COOKIE_NAME}=1(?:;|$)`).test(cookieHeader);
}

export function buildSessionHintSetCookie(input: {
  present: boolean;
  requestUrl?: string;
}): string {
  const selfHosted = isSelfHostedMode();
  const baseURL =
    process.env.BETTER_AUTH_URL || input.requestUrl || (selfHosted ? 'http://localhost:8080' : '');
  const crossSubDomain = resolveCrossSubDomainCookiePolicy({
    baseURL,
    authCookieDomain: process.env.AUTH_COOKIE_DOMAIN,
    selfHosted,
  });
  const isHttps = baseURL.startsWith('https://');
  const parts = [
    `${SESSION_HINT_COOKIE_NAME}=${input.present ? '1' : ''}`,
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${input.present ? SESSION_HINT_MAX_AGE_SECONDS : 0}`,
  ];
  if (crossSubDomain.enabled) {
    parts.push(`Domain=.${crossSubDomain.domain}`);
  }
  if (isHttps) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

export function applyHtmlCacheAndSessionHint(request: Request, response: Response): Response {
  const cookieHeader = request.headers.get('cookie');
  const hasAuthCookie = requestHasAuthCookie(cookieHeader);
  const hasSessionHint = requestHasSessionHintCookie(cookieHeader);
  const hasAuthorization = Boolean(request.headers.get('authorization'));

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  const isHtml = contentType.startsWith('text/html');
  const isCacheableMethod = request.method === 'GET' || request.method === 'HEAD';
  const pathname = new URL(request.url).pathname;

  const needsHintBackfill = hasAuthCookie && !hasSessionHint && isHtml;
  const hasExplicitCacheControl = response.headers.has('cache-control');
  const hasSetCookie = response.headers.has('set-cookie');

  const isEligiblePublicHtml =
    isHtml &&
    isCacheableMethod &&
    response.status === 200 &&
    !hasExplicitCacheControl &&
    !hasSetCookie &&
    !hasAuthCookie &&
    !hasSessionHint &&
    !hasAuthorization &&
    isPublicCacheableHtmlPath(pathname);

  const shouldSetPrivateNoCache = isHtml && !hasExplicitCacheControl && !isEligiblePublicHtml;

  if (!needsHintBackfill && !isEligiblePublicHtml && !shouldSetPrivateNoCache) {
    return response;
  }

  const headers = new Headers(response.headers);
  if (needsHintBackfill) {
    headers.append(
      'set-cookie',
      buildSessionHintSetCookie({ present: true, requestUrl: request.url }),
    );
  }
  if (isEligiblePublicHtml) {
    headers.set('cache-control', 'public, max-age=0, must-revalidate');
    headers.set('cdn-cache-control', 'public, s-maxage=600, stale-while-revalidate=3600');
  } else if (shouldSetPrivateNoCache) {
    headers.set('cache-control', 'private, no-cache');
    headers.delete('cdn-cache-control');
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// Nitro fallback hook: any unopinionated HTML response that bypassed the
// TanStack Start server wrapper still receives a safe private no-cache default.
export default definePlugin((nitroApp) => {
  nitroApp.hooks?.hook('response', (res) => {
    if (res.headers.has('cache-control')) return;
    const type = res.headers.get('content-type') ?? '';
    if (!type.startsWith('text/html')) return;
    try {
      res.headers.set('cache-control', 'no-cache');
    } catch {
      // Immutable header guards already carry an explicit policy.
    }
  });
});
