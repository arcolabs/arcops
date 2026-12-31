import { createFileRoute } from '@tanstack/react-router';
import { isValidWidgetPublicKey } from '@/lib/widget/auth';
import { getWidgetFrameConfigByPublicKey } from '@/lib/widget/service';

const LOGO_DEV_PUBLISHABLE_KEY = 'pk_demo_replace_me';
const MAX_LOGO_BYTES = 256 * 1024;
const FETCH_TIMEOUT_MS = 3000;
const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function normalizePublicDomain(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let cleaned = raw.trim().toLowerCase();
  if (!cleaned) return null;
  try {
    if (/^https?:\/\//.test(cleaned)) {
      cleaned = new URL(cleaned).hostname;
    } else {
      cleaned = cleaned.replace(/\/.*$/, '').replace(/:\d+$/, '');
    }
  } catch {
    return null;
  }
  cleaned = cleaned.replace(/^www\./, '');
  if (!HOSTNAME_RE.test(cleaned)) return null;
  if (cleaned === 'localhost' || cleaned.endsWith('.local') || cleaned.endsWith('.localhost')) {
    return null;
  }
  return cleaned;
}

async function fetchCandidateLogo(
  url: string,
): Promise<{ bytes: ArrayBuffer; contentType: string } | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: { Accept: 'image/png,image/webp,image/jpeg,image/svg+xml,image/*' },
    });
    if (!res.ok) return null;
    const rawCt = res.headers.get('content-type') ?? '';
    const contentType = rawCt.split(';')[0]?.trim().toLowerCase() ?? '';
    if (!contentType.startsWith('image/')) return null;
    const contentLength = Number(res.headers.get('content-length') ?? '0');
    if (Number.isFinite(contentLength) && contentLength > MAX_LOGO_BYTES) {
      void res.body?.cancel();
      return null;
    }
    if (!res.body) return null;
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > MAX_LOGO_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    if (total === 0) return null;
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { bytes: merged.buffer, contentType };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function handleWidgetLogoGet(
  request: Request,
  loadConfig: typeof getWidgetFrameConfigByPublicKey = getWidgetFrameConfigByPublicKey,
): Promise<Response> {
  const url = new URL(request.url);
  const pk = url.searchParams.get('pk') ?? '';
  if (!isValidWidgetPublicKey(pk)) {
    return new Response(null, { status: 404, headers: { 'Cache-Control': 'public, max-age=300' } });
  }

  const config = await loadConfig(pk);
  if (!config || !config.enabled) {
    return new Response(null, { status: 404, headers: { 'Cache-Control': 'public, max-age=300' } });
  }

  const domain = normalizePublicDomain(config.siteDomain);
  if (!domain) {
    return new Response(null, { status: 404, headers: { 'Cache-Control': 'public, max-age=300' } });
  }

  const candidates = [
    `https://img.logo.dev/${encodeURIComponent(domain)}?token=${LOGO_DEV_PUBLISHABLE_KEY}&size=96&format=png&retina=true&fallback=404`,
    `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=128`,
  ];

  for (const candidate of candidates) {
    const result = await fetchCandidateLogo(candidate);
    if (result) {
      return new Response(result.bytes, {
        status: 200,
        headers: {
          'Content-Type': result.contentType,
          'Cache-Control': 'public, max-age=86400',
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
  }

  return new Response(null, {
    status: 404,
    headers: {
      'Cache-Control': 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export const Route = createFileRoute('/api/widget/logo')({
  server: {
    handlers: {
      GET: ({ request }) => handleWidgetLogoGet(request),
    },
  },
});
