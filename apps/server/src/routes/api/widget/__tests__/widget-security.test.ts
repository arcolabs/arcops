import { Readable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, test } from 'bun:test';
import {
  buildFrameAncestorsDirective,
  buildWidgetFrameCsp,
  normalizeWidgetOrigin,
  resolveWidgetAllowedOrigins,
} from '@/lib/widget/origins';
import { generateWidgetPublicKey } from '@/lib/widget/auth';
import {
  __resetWidgetBusForTests,
  activeWidgetStreamCount,
  revokeSiteWidgetStreams,
} from '@/lib/widget/bus';
import { isPublicCacheableHtmlPath } from '@/server/html-cache';

process.env.DATABASE_URL ||= 'postgres://127.0.0.1:5432/widget_security_unit_test';

let handleWidgetFrameGet: typeof import('@/routes/widget/frame').handleWidgetFrameGet;
let serializeJsonForScriptTag: typeof import('@/routes/widget/frame').serializeJsonForScriptTag;
let handleWidgetLogoGet: typeof import('@/routes/api/widget/logo').handleWidgetLogoGet;
let deriveWidgetThreadSubject: typeof import('@/routes/api/widget/threads/index').deriveWidgetThreadSubject;
let handleWidgetSessionPost: typeof import('@/routes/api/widget/session').handleWidgetSessionPost;
let handleWidgetGuestSessionPost: typeof import('@/routes/api/widget/guest-session').handleWidgetGuestSessionPost;
let parseWidgetSubmission: typeof import('@/lib/widget/attachments').parseWidgetSubmission;
let buildWidgetAttachmentResponse: typeof import('@/routes/api/widget/threads/$threadId/messages/$messageId/attachments/$idx').buildWidgetAttachmentResponse;
let createWidgetEventStreamResponse: typeof import('@/routes/api/widget/events').createWidgetEventStreamResponse;

beforeAll(async () => {
  const frameMod = await import('@/routes/widget/frame');
  handleWidgetFrameGet = frameMod.handleWidgetFrameGet;
  serializeJsonForScriptTag = frameMod.serializeJsonForScriptTag;
  const logoMod = await import('@/routes/api/widget/logo');
  handleWidgetLogoGet = logoMod.handleWidgetLogoGet;
  const threadsMod = await import('@/routes/api/widget/threads/index');
  deriveWidgetThreadSubject = threadsMod.deriveWidgetThreadSubject;
  const sessionMod = await import('@/routes/api/widget/session');
  handleWidgetSessionPost = sessionMod.handleWidgetSessionPost;
  const guestSessionMod = await import('@/routes/api/widget/guest-session');
  handleWidgetGuestSessionPost = guestSessionMod.handleWidgetGuestSessionPost;
  const attLibMod = await import('@/lib/widget/attachments');
  parseWidgetSubmission = attLibMod.parseWidgetSubmission;
  const attMod =
    await import('@/routes/api/widget/threads/$threadId/messages/$messageId/attachments/$idx');
  buildWidgetAttachmentResponse = attMod.buildWidgetAttachmentResponse;
  const eventsMod = await import('@/routes/api/widget/events');
  createWidgetEventStreamResponse = eventsMod.createWidgetEventStreamResponse;
});

describe('widget security hardening', () => {
  test('strictly normalizes CSP frame-ancestors and falls back to none when empty', () => {
    expect(normalizeWidgetOrigin('https://app.example.com/', { allowLocalhostHttp: false })).toBe(
      'https://app.example.com',
    );
    expect(normalizeWidgetOrigin('*', { allowLocalhostHttp: false })).toBeNull();
    expect(
      normalizeWidgetOrigin('https://*.example.com', { allowLocalhostHttp: false }),
    ).toBeNull();
    expect(
      normalizeWidgetOrigin('https://example.com/path', { allowLocalhostHttp: false }),
    ).toBeNull();
    expect(
      normalizeWidgetOrigin('https://example.com; script-src *', { allowLocalhostHttp: false }),
    ).toBeNull();
    expect(normalizeWidgetOrigin('http://example.com', { allowLocalhostHttp: false })).toBeNull();
    expect(normalizeWidgetOrigin('http://localhost:3000', { allowLocalhostHttp: true })).toBe(
      'http://localhost:3000',
    );

    expect(buildFrameAncestorsDirective([])).toBe("frame-ancestors 'none'");
    expect(buildFrameAncestorsDirective(['*', 'javascript:alert(1)'])).toBe(
      "frame-ancestors 'none'",
    );

    const fallback = resolveWidgetAllowedOrigins({
      widgetAllowedOrigins: [],
      siteAllowedOrigins: 'https://a.example.com\nhttps://b.example.com/',
      siteDomain: 'fallback.test',
      allowLocalhostHttp: false,
    });
    expect(fallback).toEqual(['https://a.example.com', 'https://b.example.com']);

    const csp = buildWidgetFrameCsp(fallback);
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain('frame-ancestors https://a.example.com https://b.example.com');
    expect(csp).not.toContain('frame-ancestors *');
  });

  test('/widget paths are never CDN-cached', () => {
    expect(isPublicCacheableHtmlPath('/widget/frame')).toBe(false);
    expect(isPublicCacheableHtmlPath('/widget')).toBe(false);
  });

  test('standalone /widget/frame serves strict CSP without inline scripts and escapes config JSON', async () => {
    const pk = generateWidgetPublicKey();
    const res = await handleWidgetFrameGet(
      new Request(`https://arcops.cc/widget/frame?pk=${pk}`),
      async () => ({
        publicKey: pk,
        enabled: true,
        allowGuest: false,
        siteName: '</script><script>alert(1)</script>',
        siteDomain: 'customer.example.com',
        logoUrl: `/api/widget/logo?pk=${pk}`,
        allowedOrigins: ['https://customer.example.com'],
        theme: { title: 'Help', accentColor: '#111111' },
        maxAttachmentBytes: 10 * 1024 * 1024,
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(res.headers.get('Referrer-Policy')).toBe('same-origin');
    expect(res.headers.get('Content-Security-Policy')).toContain("script-src 'self'");
    expect(res.headers.get('Content-Security-Policy')).toContain(
      'frame-ancestors https://customer.example.com',
    );
    const html = await res.text();
    expect(html).not.toContain('/t.js');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('<script type="application/json" id="ww-config">');
    expect(html).toMatch(/<script defer src="\/widget-frame\.js\?v=[a-z0-9]+"><\/script>/);

    expect(serializeJsonForScriptTag({ x: '</script>' })).toBe('{"x":"\\u003c/script\\u003e"}');

    const missing = await handleWidgetFrameGet(
      new Request('https://arcops.cc/widget/frame?pk=bad'),
      async () => null,
    );
    expect(missing.status).toBe(404);
    expect(missing.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
  });

  test('POST /api/widget/session sets NO cookie and NO wildcard CORS', async () => {
    const pk = generateWidgetPublicKey();
    const res = await handleWidgetSessionPost(
      new Request('https://arcops.cc/api/widget/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          publicKey: pk,
          ts: Math.floor(Date.now() / 1000),
          userId: 'u1',
          sig: 'a'.repeat(64),
        }),
      }),
      {
        createSessionFn: async () => ({
          sessionToken: 'wws1.abc.def',
          expiresAt: '2026-12-28T22:00:00.000Z',
          widget: {
            publicKey: pk,
            siteName: 'Test',
            theme: {},
            maxAttachmentBytes: 10 * 1024 * 1024,
          },
        }),
      },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Set-Cookie')).toBeNull();
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    const json = (await res.json()) as { sessionToken: string };
    expect(json.sessionToken).toBe('wws1.abc.def');
  });

  test('attachment responses enforce sandbox CSP, nosniff, RFC 6266 filename, and inline only for images', async () => {
    const pngRes = await buildWidgetAttachmentResponse(
      new Request('https://arcops.cc/api/widget/threads/1/messages/2/attachments/0?inline=1'),
      {
        storageKey: 'inbox/1/2/0-aaa-报告.png',
        filename: '报告 "1".png',
        contentType: 'image/png',
        size: 4,
      },
      async () => Readable.from(Buffer.from([1, 2, 3, 4])),
    );
    expect(pngRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(pngRes.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'");
    expect(pngRes.headers.get('Cache-Control')).toBe('private, max-age=300');
    expect(pngRes.headers.get('Content-Disposition')).toContain('inline; filename="');
    expect(pngRes.headers.get('Content-Disposition')).toContain("filename*=UTF-8''");

    const pdfRes = await buildWidgetAttachmentResponse(
      new Request('https://arcops.cc/api/widget/threads/1/messages/2/attachments/0?inline=1'),
      {
        storageKey: 'inbox/1/2/0-bbb-doc.pdf',
        filename: 'doc.pdf',
        contentType: 'application/pdf',
        size: 4,
      },
      async () => Readable.from(Buffer.from('%PDF')),
    );
    expect(pdfRes.headers.get('Content-Disposition')).toStartWith('attachment;');
    expect(pdfRes.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'");
  });

  test('B5: SSE stream disconnects immediately on claims.exp and site revocation', async () => {
    __resetWidgetBusForTests();
    const ac1 = new AbortController();
    const expiredRes = createWidgetEventStreamResponse(
      new Request('https://arcops.cc/api/widget/events', { signal: ac1.signal }),
      {
        siteId: 5,
        externalUserId: 'u1',
        claims: { ver: 1, exp: Math.floor(Date.now() / 1000) - 1 },
      },
      { heartbeatMs: 60_000 },
    );
    const expiredBody = await expiredRes.text();
    expect(expiredBody).toContain('widget_session_expired');
    expect(activeWidgetStreamCount(5, 'u1')).toBe(0);

    const ac2 = new AbortController();
    const liveRes = createWidgetEventStreamResponse(
      new Request('https://arcops.cc/api/widget/events', { signal: ac2.signal }),
      {
        siteId: 5,
        externalUserId: 'u1',
        claims: { ver: 1, exp: Math.floor(Date.now() / 1000) + 3600 },
      },
      { heartbeatMs: 60_000 },
    );
    expect(activeWidgetStreamCount(5, 'u1')).toBe(1);
    revokeSiteWidgetStreams(5, { minVersion: 2 });
    const liveBody = await liveRes.text();
    expect(liveBody).toContain('widget_session_revoked');
    expect(activeWidgetStreamCount(5, 'u1')).toBe(0);

    // Grace-clamped stream terminates automatically once graceExpiresAtMs elapses.
    const ac3 = new AbortController();
    const graceRes = createWidgetEventStreamResponse(
      new Request('https://arcops.cc/api/widget/events', { signal: ac3.signal }),
      {
        siteId: 5,
        externalUserId: 'u2',
        claims: { ver: 1, exp: Math.floor(Date.now() / 1000) + 3600 },
      },
      { heartbeatMs: 60_000 },
    );
    expect(activeWidgetStreamCount(5, 'u2')).toBe(1);
    revokeSiteWidgetStreams(5, {
      minVersion: 1,
      graceVersion: 1,
      graceExpiresAtMs: Date.now() + 25,
    });
    const graceBody = await graceRes.text();
    expect(graceBody).toContain('widget_session_expired');
    expect(activeWidgetStreamCount(5, 'u2')).toBe(0);
  });

  test('B8 & Adv1 & B1/B2/B7: static invariants hold across inbox.ts, w.js, and widget-frame.js', () => {
    const inboxSrc = readFileSync(join(import.meta.dir, '../../../../lib/inbox.ts'), 'utf8');
    const markAllIdx = inboxSrc.indexOf('export async function markAllThreadsRead');
    expect(markAllIdx).toBeGreaterThan(-1);
    expect(inboxSrc.slice(markAllIdx)).toContain('inboxThreads.externalUserId');

    // Inbound email thread matching MUST stay restricted to channel='email' and exclude guest/unverified threads.
    const refIdx = inboxSrc.indexOf('const referencedMessages = await db');
    expect(refIdx).toBeGreaterThan(-1);
    const threadMatchSlice = inboxSrc.slice(refIdx, refIdx + 2600);
    const emailChannelFilters = threadMatchSlice.match(/eq\(inboxThreads\.channel,\s*'email'\)/g);
    expect(emailChannelFilters?.length).toBe(2);
    expect(threadMatchSlice).toContain("->>'guest')::boolean, false) = false");
    expect(threadMatchSlice).toContain("->>'email_verified')::boolean, true) = true");

    const wJs = readFileSync(join(import.meta.dir, '../../../../../public/w.js'), 'utf8');
    expect(wJs).toContain('w.location.origin + w.location.pathname');
    expect(wJs).toContain('authSentKey');
    expect(wJs).toContain('authRejectedKey');
    expect(wJs).toContain('isAuthTimestampFresh');
    expect(wJs).toContain('arcops:widget:auth-expired');
    expect(wJs).toContain('onAuthExpired');
    expect(wJs).toContain('arcops:widget:reset');
    expect(wJs).toContain('allow-popups allow-popups-to-escape-sandbox');

    const frameJs = readFileSync(
      join(import.meta.dir, '../../../../../public/widget-frame.js'),
      'utf8',
    );
    expect(frameJs).toContain('authGeneration');
    expect(frameJs).toContain('ww-messages-list');
    expect(frameJs).toContain('arcops:widget:auth_needed');
    expect(frameJs).toContain('hideBranding');
    expect(frameJs).toContain('utm_source=widget');
  });

  test('GET /api/widget/logo rejects invalid pk, disabled widgets, and non-public domains', async () => {
    const invalidRes = await handleWidgetLogoGet(
      new Request('https://arcops.cc/api/widget/logo?pk=bad'),
      async () => null,
    );
    expect(invalidRes.status).toBe(404);

    const pk = generateWidgetPublicKey();
    const disabledRes = await handleWidgetLogoGet(
      new Request(`https://arcops.cc/api/widget/logo?pk=${pk}`),
      async () => ({
        publicKey: pk,
        enabled: false,
        allowGuest: false,
        siteName: 'Disabled',
        siteDomain: 'example.com',
        logoUrl: `/api/widget/logo?pk=${pk}`,
        allowedOrigins: [],
        theme: {},
        maxAttachmentBytes: 10 * 1024 * 1024,
      }),
    );
    expect(disabledRes.status).toBe(404);

    const localhostRes = await handleWidgetLogoGet(
      new Request(`https://arcops.cc/api/widget/logo?pk=${pk}`),
      async () => ({
        publicKey: pk,
        enabled: true,
        allowGuest: false,
        siteName: 'Local',
        siteDomain: 'http://localhost:3000',
        logoUrl: `/api/widget/logo?pk=${pk}`,
        allowedOrigins: [],
        theme: {},
        maxAttachmentBytes: 10 * 1024 * 1024,
      }),
    );
    expect(localhostRes.status).toBe(404);
  });

  test('deriveWidgetThreadSubject supports optional subject with first-line fallback', () => {
    expect(deriveWidgetThreadSubject('  Billing question  ', 'Body line')).toBe('Billing question');
    expect(deriveWidgetThreadSubject('S'.repeat(250), 'Body line').length).toBe(200);
    expect(deriveWidgetThreadSubject(null, '\n\n  First line here\nSecond line')).toBe(
      'First line here',
    );
    const longLine = 'A'.repeat(120);
    const truncated = deriveWidgetThreadSubject('', longLine);
    expect(truncated.length).toBe(80);
    expect(truncated.endsWith('...')).toBe(true);
    expect(deriveWidgetThreadSubject(undefined, '   \n  ')).toBe('Support conversation');
  });

  test('POST /api/widget/guest-session sets no-store, nosniff, NO cookie, and NO wildcard CORS', async () => {
    const pk = generateWidgetPublicKey();
    const res = await handleWidgetGuestSessionPost(
      new Request('https://arcops.cc/api/widget/guest-session', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://customer.example.com',
        },
        body: JSON.stringify({ publicKey: pk }),
      }),
      {
        createGuestSessionFn: async () => ({
          sessionToken: 'wws1.guest.sig',
          expiresAt: '2026-12-28T22:00:00.000Z',
          guestToken: 'g1.0123456789abcdef0123456789abcdef.1900000000.mac',
          guestId: '0123456789abcdef0123456789abcdef',
        }),
      },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Set-Cookie')).toBeNull();
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
    const json = (await res.json()) as {
      sessionToken: string;
      guestToken: string;
      guestId: string;
    };
    expect(json.sessionToken).toBe('wws1.guest.sig');
    expect(json.guestToken.startsWith('g1.')).toBe(true);
    expect(json.guestId).toHaveLength(32);
  });

  test('isWidgetGuestOriginAllowed accepts iOS WebKit cross-site same-origin iframe fetches and rejects untrusted origins/paths', async () => {
    const { isWidgetGuestOriginAllowed } = await import('@/lib/widget/origins');
    const allowedOrigins = ['https://loop.example.com', 'https://www.loop.example.com'];
    const widgetHostOrigins = ['https://arcops.cc'];

    // iOS Chrome / Safari WKWebView sends Sec-Fetch-Site: cross-site for same-origin fetches
    // inside a cross-site iframe, and may strip Referer to origin root `/`.
    expect(
      isWidgetGuestOriginAllowed({
        allowedOrigins,
        widgetHostOrigins,
        originHeader: 'https://arcops.cc',
        secFetchSite: 'cross-site',
        refererHeader: 'https://arcops.cc/',
        allowLocalhostHttp: false,
      }),
    ).toBe(true);

    expect(
      isWidgetGuestOriginAllowed({
        allowedOrigins,
        widgetHostOrigins,
        originHeader: 'https://arcops.cc',
        secFetchSite: 'cross-site',
        refererHeader: 'https://arcops.cc/widget/frame?pk=ww_554dc7c7ba5432d0ebf4704e',
        allowLocalhostHttp: false,
      }),
    ).toBe(true);

    expect(
      isWidgetGuestOriginAllowed({
        allowedOrigins,
        widgetHostOrigins,
        originHeader: 'https://arcops.cc',
        secFetchSite: null,
        refererHeader: null,
        allowLocalhostHttp: false,
      }),
    ).toBe(true);

    // Other paths on widget host origin are still rejected.
    expect(
      isWidgetGuestOriginAllowed({
        allowedOrigins,
        widgetHostOrigins,
        originHeader: 'https://arcops.cc',
        secFetchSite: 'cross-site',
        refererHeader: 'https://arcops.cc/other-page',
        allowLocalhostHttp: false,
      }),
    ).toBe(false);

    // Untrusted third-party Origin is always rejected.
    expect(
      isWidgetGuestOriginAllowed({
        allowedOrigins,
        widgetHostOrigins,
        originHeader: 'https://evil.example',
        secFetchSite: 'cross-site',
        refererHeader: 'https://evil.example/',
        allowLocalhostHttp: false,
      }),
    ).toBe(false);
  });

  test('parseWidgetSubmission blocks guest attachments (multipart files and JSON attachmentIds) with 403', async () => {
    const jsonReq = new Request('https://arcops.cc/api/widget/threads', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: 'Hello',
        email: 'guest@example.com',
        attachmentIds: ['att_1'],
      }),
    });
    await expect(
      parseWidgetSubmission(jsonReq, {
        maxFileBytes: 1024 * 1024,
        requireSubject: false,
        forbidAttachments: true,
      }),
    ).rejects.toMatchObject({ httpStatus: 403, code: 'guest_attachments_forbidden' });

    const form = new FormData();
    form.append('body', 'Hello');
    form.append('email', 'guest@example.com');
    form.append('attachments', new File(['hi'], 'note.txt', { type: 'text/plain' }));
    const multipartReq = new Request('https://arcops.cc/api/widget/threads', {
      method: 'POST',
      body: form,
    });
    await expect(
      parseWidgetSubmission(multipartReq, {
        maxFileBytes: 1024 * 1024,
        requireSubject: false,
        forbidAttachments: true,
      }),
    ).rejects.toMatchObject({ httpStatus: 403, code: 'guest_attachments_forbidden' });
  });
});
