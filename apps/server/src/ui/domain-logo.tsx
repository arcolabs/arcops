import { useState, type ReactNode } from 'react';

const LOGO_DEV_PUBLISHABLE_KEY = 'pk_demo_replace_me';

export function logoDevUrl(value: string, size: number): string | null {
  const domain = normalizeLogoDomain(value);
  if (!domain) return null;

  const params = new URLSearchParams({
    token: LOGO_DEV_PUBLISHABLE_KEY,
    size: String(size),
    format: 'png',
    retina: 'true',
    fallback: '404',
  });
  return `https://img.logo.dev/${encodeURIComponent(domain)}?${params}`;
}

export function productLogoSources(
  domain: string,
  size: number,
  logoUrl?: string | null,
): string[] {
  const preferred = logoUrl?.trim() || null;
  const domainFallback = logoDevUrl(domain, size);
  return [...new Set([preferred, domainFallback].filter((src): src is string => Boolean(src)))];
}

export function DomainLogo({
  domain,
  size,
  className,
  fallback,
  logoUrl,
}: {
  domain: string;
  size: number;
  className?: string;
  fallback: ReactNode;
  logoUrl?: string | null;
}) {
  const sources = productLogoSources(domain, size, logoUrl);
  const [failedSources, setFailedSources] = useState<ReadonlySet<string>>(() => new Set());
  const src = sources.find((candidate) => !failedSources.has(candidate));

  if (!src) return fallback;
  return (
    <img
      className={className}
      src={src}
      alt=""
      width={size}
      height={size}
      referrerPolicy="no-referrer"
      onError={() => setFailedSources((current) => new Set(current).add(src))}
    />
  );
}

function normalizeLogoDomain(value: string): string | null {
  const candidate = value.trim();
  if (!candidate) return null;
  try {
    const url = new URL(candidate.includes('://') ? candidate : `https://${candidate}`);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    const hostname = url.hostname.toLowerCase().replace(/\.$/, '');
    if (!isLikelyPublicHostname(hostname)) return null;
    return hostname || null;
  } catch {
    return null;
  }
}

function isLikelyPublicHostname(hostname: string): boolean {
  // Logo providers are called from authenticated pages. Refuse local, test,
  // single-label, and IP-literal hosts so internal site names never leave the
  // browser. DNS verification belongs at site provisioning; this client-side
  // gate is the privacy fail-safe for existing rows.
  if (!hostname || !hostname.includes('.') || hostname.includes(':')) return false;
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  )
    return false;
  if (hostname.endsWith('.test') || hostname.endsWith('.example') || hostname.endsWith('.invalid'))
    return false;
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname)) return false;
  return true;
}
