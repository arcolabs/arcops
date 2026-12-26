import { describe, expect, test } from 'bun:test';
import {
  applyHtmlCacheAndSessionHint,
  isPublicCacheableHtmlPath,
  SESSION_HINT_COOKIE_NAME,
} from './html-cache';

function htmlResponse(init?: ResponseInit): Response {
  const headers = new Headers(init?.headers);
  if (!headers.has('content-type')) headers.set('content-type', 'text/html; charset=utf-8');
  return new Response('<html></html>', { status: init?.status ?? 200, headers });
}

describe('isPublicCacheableHtmlPath', () => {
  test('allows public marketing and docs pages', () => {
    expect(isPublicCacheableHtmlPath('/')).toBe(true);
    expect(isPublicCacheableHtmlPath('/pricing')).toBe(true);
    expect(isPublicCacheableHtmlPath('/mcp')).toBe(true);
    expect(isPublicCacheableHtmlPath('/docs')).toBe(true);
    expect(isPublicCacheableHtmlPath('/docs/connector')).toBe(true);
  });

  test('blocks private, auth, shared report, and API paths', () => {
    expect(isPublicCacheableHtmlPath('/s/s_1_token')).toBe(false);
    expect(isPublicCacheableHtmlPath('/w/acme/overview')).toBe(false);
    expect(isPublicCacheableHtmlPath('/overview')).toBe(false);
    expect(isPublicCacheableHtmlPath('/login')).toBe(false);
    expect(isPublicCacheableHtmlPath('/onboarding')).toBe(false);
    expect(isPublicCacheableHtmlPath('/api/sites')).toBe(false);
    expect(isPublicCacheableHtmlPath('/preview/abc')).toBe(false);
  });
});

describe('applyHtmlCacheAndSessionHint', () => {
  test('marks anonymous 200 marketing HTML with public Cache-Control and CDN-Cache-Control', () => {
    const req = new Request('https://arcops.cc/pricing');
    const res = applyHtmlCacheAndSessionHint(req, htmlResponse());
    expect(res.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    expect(res.headers.get('cdn-cache-control')).toBe(
      'public, s-maxage=600, stale-while-revalidate=3600',
    );
    expect(res.headers.get('set-cookie')).toBeNull();
  });

  test('never caches authenticated requests and backfills the lightweight session hint cookie', () => {
    const req = new Request('https://arcops.cc/', {
      headers: { cookie: '__Secure-arcops.session_token=secret123' },
    });
    const res = applyHtmlCacheAndSessionHint(req, htmlResponse());
    expect(res.headers.get('cache-control')).toBe('private, no-cache');
    expect(res.headers.get('cdn-cache-control')).toBeNull();
    expect(res.headers.get('set-cookie')).toContain(`${SESSION_HINT_COOKIE_NAME}=1`);
  });

  test('never caches private /s/ shared reports or non-200 pages', () => {
    const shareRes = applyHtmlCacheAndSessionHint(
      new Request('https://arcops.cc/s/s_1_abcdef'),
      htmlResponse(),
    );
    expect(shareRes.headers.get('cache-control')).toBe('private, no-cache');
    expect(shareRes.headers.get('cdn-cache-control')).toBeNull();

    const notFoundRes = applyHtmlCacheAndSessionHint(
      new Request('https://arcops.cc/pricing'),
      htmlResponse({ status: 404 }),
    );
    expect(notFoundRes.headers.get('cache-control')).toBe('private, no-cache');
    expect(notFoundRes.headers.get('cdn-cache-control')).toBeNull();
  });

  test('preserves explicit Cache-Control headers set by handlers', () => {
    const res = applyHtmlCacheAndSessionHint(
      new Request('https://arcops.cc/pricing'),
      htmlResponse({ headers: { 'cache-control': 'no-store' } }),
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('cdn-cache-control')).toBeNull();
  });
});
