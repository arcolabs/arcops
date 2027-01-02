import { isSelfHostedMode } from '@/lib/auth-policy';

function normalizeHost(raw: string | undefined): string {
  if (!raw) return '';
  return raw
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/[/?#].*$/, '')
    .replace(/:\d+$/, '')
    .replace(/\.+$/, '');
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function canonicalHostRedirect(request: Request): Response | null {
  if (isSelfHostedMode()) return null;

  const canonicalHost = normalizeHost(process.env.CANONICAL_HOST);
  const configuredRedirectHost = normalizeHost(process.env.CANONICAL_WWW_REDIRECT_HOST);
  if (!canonicalHost && !configuredRedirectHost) return null;

  const targetHost = canonicalHost || configuredRedirectHost.replace(/^www\./, '');
  const redirectHost =
    configuredRedirectHost ||
    (canonicalHost && !canonicalHost.startsWith('www.') ? `www.${canonicalHost}` : '');

  if (!targetHost || !redirectHost || redirectHost === targetHost) return null;

  const host = request.headers.get('host')?.trim();
  if (!host) return null;

  const redirectPattern = new RegExp(`^${escapeRegex(redirectHost)}(?::\\d+)?$`, 'i');
  if (!redirectPattern.test(host)) return null;

  const url = new URL(request.url);
  return new Response(null, {
    status: 308,
    headers: {
      Location: `https://${targetHost}${url.pathname}${url.search}`,
    },
  });
}
