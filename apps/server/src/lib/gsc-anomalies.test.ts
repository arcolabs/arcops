import { describe, expect, mock, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';
import { utcDayKey } from '@/lib/utc-day';
import { retiredRouteResponse } from '@/server/retired-routes';

mock.module('@/db/client', () => ({ db: {} }));

const {
  checkIndexedHttpUrlStatus,
  detectIndexedHttpUrls,
  evaluateGscTrafficDrops,
  extractHtmlSeoSignals,
  isUtilityOrAuthPathname,
  probeAiCrawlerAccess,
  probeAiCrawlerAccessStatus,
  probeKeyUrlHealth,
  probePlaintextHttpRedirect,
  probePlaintextHttpRedirectStatus,
  runGscAnomalyChecks,
  sampleStratifiedSitemapUrls,
} = await import('@/lib/gsc-anomalies');

function buildDateSeries(
  anchorDate: string,
  daysBack: number,
  clicksPerDay: number,
  impressionsPerDay: number,
  recent7Clicks?: number,
  recent7Impressions?: number,
) {
  const [y, m, d] = anchorDate.split('-').map(Number);
  const rows: Array<{ date: string; clicks: number; impressions: number }> = [];
  for (let i = daysBack - 1; i >= 0; i--) {
    const dt = utcDayKey(new Date(Date.UTC(y, m - 1, d - i)));
    const isRecent = i < 7;
    rows.push({
      date: dt,
      clicks: isRecent && recent7Clicks !== undefined ? recent7Clicks : clicksPerDay,
      impressions:
        isRecent && recent7Impressions !== undefined ? recent7Impressions : impressionsPerDay,
    });
  }
  return rows;
}

describe('GSC anomaly detector', () => {
  test('Rule 1 fires on >=40% 7d vs 28d click & impression drop above baseline volume floor', () => {
    // 35 days: 28d baseline @ 20 clicks/day (140/wk) & 400 imp/day (2800/wk),
    // recent 7d @ 5 clicks/day (35/wk = -75%) & 120 imp/day (840/wk = -70%).
    const rows = buildDateSeries('2026-12-05', 35, 20, 400, 5, 120);
    const res = evaluateGscTrafficDrops({ rows });

    expect(res.summary.anchor_date).toBe('2026-12-05');
    expect(res.summary.baseline_days).toBe(28);
    expect(res.summary.recent_days).toBe(7);
    expect(res.summary.recent_7d.clicks).toBe(35);
    expect(res.summary.baseline_weekly.clicks).toBe(140);
    expect(res.summary.clicks_change_pct).toBe(-75);
    expect(res.summary.impressions_change_pct).toBe(-70);
    expect(res.anomalies.map((a) => a.metric).sort()).toEqual([
      'gsc_clicks_drop_7d_vs_28d',
      'gsc_impressions_drop_7d_vs_28d',
    ]);
  });

  test('Rule 1 respects baseline volume floor so low-volume sites do not trigger noisy alerts', () => {
    // Drop is 80%, but baseline weekly clicks = 14 (< 50 floor) and impressions = 140 (< 500 floor)
    const rows = buildDateSeries('2026-12-05', 35, 2, 20, 0, 4);
    const res = evaluateGscTrafficDrops({ rows });
    expect(res.anomalies).toHaveLength(0);
  });

  test('Rule 2 detects HTTP 404/500, noindex, and canonical mismatch while accepting valid pages', async () => {
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

    // 1) HTTP 500
    const errProbe = await probeKeyUrlHealth('https://example.com/broken', {
      lookupFn: publicLookup,
      fetchFn: async () => new Response('Server Error', { status: 500 }),
    });
    expect(errProbe.anomalies).toHaveLength(1);
    expect(errProbe.anomalies[0].metric).toBe('url_http_error');
    expect(errProbe.anomalies[0].severity).toBe('critical');

    // 2) noindex meta + canonical pointing to another URL
    const driftHtml = `
      <html><head>
        <meta content="noindex, nofollow" name="robots" />
        <link href="https://example.com/other-page" rel="canonical" />
      </head></html>
    `;
    const driftProbe = await probeKeyUrlHealth('https://example.com/pricing', {
      lookupFn: publicLookup,
      fetchFn: async () =>
        new Response(driftHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    });
    expect(driftProbe.has_noindex).toBe(true);
    expect(driftProbe.canonical_url).toBe('https://example.com/other-page');
    expect(driftProbe.anomalies.map((a) => a.metric).sort()).toEqual([
      'url_canonical_mismatch',
      'url_noindex_detected',
    ]);

    // 3) Healthy canonical + trailing slash tolerance
    const cleanHtml = `
      <html><head>
        <meta name="robots" content="index, follow" />
        <link rel="canonical" href="https://example.com/pricing/" />
      </head></html>
    `;
    const okProbe = await probeKeyUrlHealth('https://example.com/pricing', {
      lookupFn: publicLookup,
      fetchFn: async () =>
        new Response(cleanHtml, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    });
    expect(okProbe.anomalies).toHaveLength(0);
  });

  test('extractHtmlSeoSignals handles arbitrary attribute ordering and X-Robots-Tag', async () => {
    const sig = extractHtmlSeoSignals(
      '<LINK HREF="/docs" REL="canonical"><META CONTENT="index, NoIndex" NAME="GoogleBot">',
    );
    expect(sig.canonicalUrl).toBe('/docs');
    expect(sig.hasNoindex).toBe(true);

    const headerProbe = await probeKeyUrlHealth('https://example.com/xrobots', {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async () =>
        new Response('ok', {
          status: 200,
          headers: { 'content-type': 'text/plain', 'x-robots-tag': 'noindex' },
        }),
    });
    expect(headerProbe.anomalies.map((a) => a.metric)).toEqual(['url_noindex_detected']);
  });

  test('probeKeyUrlHealth blocks SSRF redirect hops manually before fetching next hop', async () => {
    const visited: string[] = [];
    const probe = await probeKeyUrlHealth('https://example.com/start', {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async (input) => {
        visited.push(String(input));
        return new Response('', {
          status: 302,
          headers: { location: 'https://127.0.0.1/internal' },
        });
      },
    });
    expect(visited).toEqual(['https://example.com/start']);
    expect(probe.http_status).toBeNull();
    expect(probe.error).toBe('url_points_to_internal_network');
  });

  test('runGscAnomalyChecks emits gsc.anomaly.detected and deduplicates repeated daily anomalies', async () => {
    const trafficRows = buildDateSeries('2026-12-05', 35, 30, 500, 3, 50);
    const emitted: Array<{ siteId: number; type: string; data: any }> = [];
    const seenEvents: Array<{ metric: string; url: string | null }> = [];

    const mockDb: any = {
      select() {
        let table = '';
        let whereCount = 0;
        const chain: any = {
          from(t: Table) {
            table = getTableName(t);
            return chain;
          },
          innerJoin() {
            return chain;
          },
          where() {
            whereCount += 1;
            return chain;
          },
          groupBy() {
            return chain;
          },
          orderBy() {
            return chain;
          },
          limit() {
            return chain;
          },
          then(resolve: (rows: any[]) => unknown) {
            void whereCount;
            if (table === 'gsc_site_links') {
              return Promise.resolve([{ id: 7, domain: 'example.com' }]).then(resolve);
            }
            if (table === 'gsc_daily_totals') {
              return Promise.resolve(trafficRows).then(resolve);
            }
            if (table === 'gsc_daily_pages') {
              return Promise.resolve([]).then(resolve);
            }
            if (table === 'outbound_events') {
              return Promise.resolve([]).then(resolve);
            }
            return Promise.resolve([]).then(resolve);
          },
        };
        return chain;
      },
    };

    const res = await runGscAnomalyChecks({
      db: mockDb,
      now: new Date('2026-12-08T06:15:00.000Z'),
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async (input) => {
        const url = String(input);
        if (url.startsWith('http://')) {
          return new Response('', {
            status: 301,
            headers: { location: 'https://example.com/' },
          });
        }
        if (url.endsWith('/sitemap.xml') || url.endsWith('/sitemap-index.xml')) {
          return new Response('Not Found', { status: 404 });
        }
        return new Response(
          '<html><head><link rel="canonical" href="https://example.com/" /></head></html>',
          {
            status: 200,
            headers: { 'content-type': 'text/html' },
          },
        );
      },
      sendOpsAlertFn: async () => true,
      emitEventFn: async (siteId, type, data) => {
        emitted.push({ siteId, type, data });
        seenEvents.push({ metric: String(data.metric), url: (data.url as string | null) ?? null });
        return { id: emitted.length, uid: `evt_${emitted.length}`, deliveries: 1 } as any;
      },
    });

    expect(res.sitesChecked).toBe(1);
    expect(res.anomaliesDetected).toBe(2);
    expect(res.eventsEmitted).toBe(2);
    expect(emitted.every((e) => e.type === 'gsc.anomaly.detected' && e.siteId === 7)).toBe(true);
    expect(seenEvents.map((e) => e.metric).sort()).toEqual([
      'gsc_clicks_drop_7d_vs_28d',
      'gsc_impressions_drop_7d_vs_28d',
    ]);
  });

  test('runGscAnomalyChecks upserts gsc_drop/url_probe issues and auto-resolves clean URLs', async () => {
    const trafficRows = buildDateSeries('2026-12-05', 35, 30, 500, 3, 50);
    const upserted: Array<{ kind: string; fingerprint: string; mode: string }> = [];
    const resolved: string[] = [];

    const mockDb: any = {
      select() {
        let table = '';
        const chain: any = {
          from(t: Table) {
            table = getTableName(t);
            return chain;
          },
          innerJoin() {
            return chain;
          },
          where() {
            return chain;
          },
          groupBy() {
            return chain;
          },
          orderBy() {
            return chain;
          },
          limit() {
            return chain;
          },
          then(resolve: (rows: any[]) => unknown) {
            if (table === 'gsc_site_links') {
              return Promise.resolve([{ id: 7, orgId: 'org_7', domain: 'example.com' }]).then(
                resolve,
              );
            }
            if (table === 'gsc_daily_totals') {
              return Promise.resolve(trafficRows).then(resolve);
            }
            if (table === 'gsc_daily_pages') {
              return Promise.resolve([{ page: 'https://example.com/ok', clicks: 20 }]).then(
                resolve,
              );
            }
            return Promise.resolve([]).then(resolve);
          },
        };
        return chain;
      },
    };

    await runGscAnomalyChecks({
      db: mockDb,
      now: new Date('2026-12-08T06:15:00.000Z'),
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async (input) => {
        const url = String(input);
        if (url.startsWith('http://')) {
          return new Response('', {
            status: 301,
            headers: { location: 'https://example.com/' },
          });
        }
        if (url.endsWith('/sitemap.xml') || url.endsWith('/sitemap-index.xml')) {
          return new Response('Not Found', { status: 404 });
        }
        if (url === 'https://example.com/') {
          return new Response('err', { status: 500 });
        }
        return new Response(
          '<html><head><link rel="canonical" href="https://example.com/ok" /></head></html>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      },
      sendOpsAlertFn: async () => true,
      emitEventFn: async () => null,
      upsertIssueFn: async (input) => {
        upserted.push({
          kind: input.kind,
          fingerprint: input.fingerprint,
          mode: input.verificationMode ?? 'manual',
        });
        return { issue: {} as any, action: 'created' };
      },
      resolveIssueFn: async (_orgId, _siteId, fp) => {
        resolved.push(fp);
        return null;
      },
    });

    expect(upserted).toContainEqual({
      kind: 'gsc_drop',
      fingerprint: 'gsc_clicks_drop_7d_vs_28d',
      mode: 'metric_window_7d',
    });
    expect(upserted).toContainEqual({
      kind: 'url_probe',
      fingerprint: 'url_probe:url_http_error:https://example.com/',
      mode: 'instant_probe',
    });
    expect(resolved).toContain('url_probe:url_http_error:https://example.com/ok');
    expect(resolved).toContain('url_probe:url_noindex_detected:https://example.com/ok');
    expect(resolved).toContain('url_probe:url_canonical_mismatch:https://example.com/ok');
  });

  test('detects plaintext http:// 200, AI crawler 403, indexed http:// GSC URLs, sitemap 404s, and routes critical alerts to sendOpsAlert', async () => {
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

    const http200 = await probePlaintextHttpRedirect('partner.example.com', {
      lookupFn: publicLookup,
      fetchFn: async () => new Response('<html>insecure</html>', { status: 200 }),
    });
    expect(http200?.metric).toBe('url_plaintext_http_200');
    expect(http200?.severity).toBe('critical');

    const blockedBots = await probeAiCrawlerAccess('partner.example.com', {
      lookupFn: publicLookup,
      fetchFn: async (_url, init) => {
        const ua = String((init?.headers as Record<string, string>)?.['user-agent'] ?? '');
        if (ua.includes('GPTBot') || ua.includes('ClaudeBot')) {
          return new Response('Forbidden', { status: 403 });
        }
        return new Response('ok', { status: 200 });
      },
    });
    expect(blockedBots).toHaveLength(1);
    expect(blockedBots[0]!.metric).toBe('ai_crawler_blocked_403');
    expect(blockedBots[0]!.observed).toContain('GPTBot');
    expect(blockedBots[0]!.observed).toContain('ClaudeBot');

    // Stratified sitemap sampling distributes across templates/locales.
    const urls = [
      ...Array.from({ length: 10 }, (_, i) => `https://partner.example.com/en/models/m-${i}`),
      ...Array.from({ length: 10 }, (_, i) => `https://partner.example.com/es/models/m-${i}`),
      ...Array.from({ length: 10 }, (_, i) => `https://partner.example.com/pt-br/tools/t-${i}`),
    ];
    const sample = sampleStratifiedSitemapUrls(urls, 16, 0);
    expect(sample).toHaveLength(16);
    expect(sample.some((u) => u.includes('/en/models/'))).toBe(true);
    expect(sample.some((u) => u.includes('/es/models/'))).toBe(true);
    expect(sample.some((u) => u.includes('/pt-br/tools/'))).toBe(true);

    // End-to-end check: http:// indexed in GSC + sitemap URL 404 + sendOpsAlert with real siteDomain.
    const opsAlerts: Array<Record<string, unknown>> = [];
    const mockDb: any = {
      select() {
        let table = '';
        const chain: any = {
          from(t: Table) {
            table = getTableName(t);
            return chain;
          },
          innerJoin() {
            return chain;
          },
          where() {
            return chain;
          },
          groupBy() {
            return chain;
          },
          orderBy() {
            return chain;
          },
          limit() {
            return chain;
          },
          then(resolve: (rows: any[]) => unknown) {
            if (table === 'gsc_site_links') {
              return Promise.resolve([
                { id: 6, orgId: 'org_6', domain: 'partner.example.com' },
              ]).then(resolve);
            }
            if (table === 'gsc_daily_totals') {
              return Promise.resolve([]).then(resolve);
            }
            if (table === 'gsc_daily_pages') {
              return Promise.resolve([
                { page: 'http://partner.example.com/', clicks: 4, impressions: 25 },
              ]).then(resolve);
            }
            return Promise.resolve([]).then(resolve);
          },
        };
        return chain;
      },
    };

    const res = await runGscAnomalyChecks({
      db: mockDb,
      now: new Date('2026-12-25T06:15:00Z'),
      lookupFn: publicLookup,
      fetchFn: async (input, init) => {
        const url = String(input);
        const ua = String((init?.headers as Record<string, string>)?.['user-agent'] ?? '');
        if (url === 'http://partner.example.com/') {
          return new Response('<html>plaintext</html>', { status: 200 });
        }
        if (ua.includes('GPTBot')) {
          return new Response('Forbidden', { status: 403 });
        }
        if (url === 'https://partner.example.com/sitemap.xml') {
          return new Response(
            '<urlset><url><loc>https://partner.example.com/en/broken-page</loc></url></urlset>',
            { status: 200, headers: { 'content-type': 'application/xml' } },
          );
        }
        if (url === 'https://partner.example.com/en/broken-page') {
          return new Response('Not Found', { status: 404 });
        }
        return new Response(
          '<html><head><link rel="canonical" href="https://partner.example.com/" /></head></html>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      },
      emitEventFn: async () => null,
      sendOpsAlertFn: async (input) => {
        opsAlerts.push(input as unknown as Record<string, unknown>);
        return true;
      },
    });

    expect(res.opsAlertsSent).toBeGreaterThanOrEqual(4);
    const codes = opsAlerts.map((a) => a.code);
    expect(codes).toContain('gsc_gsc_http_url_indexed');
    expect(codes).toContain('gsc_url_plaintext_http_200');
    expect(codes).toContain('gsc_ai_crawler_blocked_403');
    expect(codes).toContain('gsc_url_http_error');
    expect(opsAlerts.every((a) => a.siteDomain === 'partner.example.com')).toBe(true);
  });

  test('does not falsely resolve plaintext HTTP or AI crawler issues when probes fail (DNS/network unknown)', async () => {
    const failingLookup = async () => {
      throw new Error('ENOTFOUND');
    };
    const httpOutcome = await probePlaintextHttpRedirectStatus('partner.example.com', {
      lookupFn: failingLookup,
    });
    expect(httpOutcome.status).toBe('unknown');

    const botOutcome = await probeAiCrawlerAccessStatus('partner.example.com', {
      lookupFn: failingLookup,
    });
    expect(botOutcome.status).toBe('unknown');

    // One bot succeeds (200) and one bot errors (503) -> inconclusive (unknown), NOT ok.
    const partialBot = await probeAiCrawlerAccessStatus('partner.example.com', {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async (_url, init) => {
        const ua = String((init?.headers as Record<string, string>)?.['user-agent'] ?? '');
        if (ua.includes('GPTBot')) return new Response('ok', { status: 200 });
        return new Response('unavailable', { status: 503 });
      },
    });
    expect(partialBot.status).toBe('unknown');

    // Canonical apex -> www 301 redirect that ends in 403 must be detected as blocked (anomaly), NOT ok.
    const redirectTo403 = await probeAiCrawlerAccessStatus('partner.example.com', {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async (input) => {
        const url = String(input);
        if (url === 'https://partner.example.com/') {
          return new Response('', {
            status: 301,
            headers: { location: 'https://www.partner.example.com/' },
          });
        }
        return new Response('Forbidden', { status: 403 });
      },
    });
    expect(redirectTo403.status).toBe('anomaly');
    if (redirectTo403.status === 'anomaly') {
      expect(redirectTo403.anomalies[0]!.observed).toContain('GPTBot');
      expect(redirectTo403.anomalies[0]!.observed).toContain('ClaudeBot');
    }

    const resolved: string[] = [];
    const mockDb: any = {
      select() {
        let table = '';
        const chain: any = {
          from(t: Table) {
            table = getTableName(t);
            return chain;
          },
          innerJoin() {
            return chain;
          },
          where() {
            return chain;
          },
          groupBy() {
            return chain;
          },
          orderBy() {
            return chain;
          },
          limit() {
            return chain;
          },
          then(resolve: (rows: any[]) => unknown) {
            if (table === 'gsc_site_links') {
              return Promise.resolve([
                { id: 6, orgId: 'org_6', domain: 'partner.example.com' },
              ]).then(resolve);
            }
            return Promise.resolve([]).then(resolve);
          },
        };
        return chain;
      },
    };

    await runGscAnomalyChecks({
      db: mockDb,
      now: new Date('2026-12-25T06:15:00Z'),
      lookupFn: failingLookup,
      emitEventFn: async () => null,
      sendOpsAlertFn: async () => true,
      resolveIssueFn: async (_orgId, _siteId, fp) => {
        resolved.push(fp);
        return null;
      },
    });

    expect(resolved).not.toContain('url_probe:url_plaintext_http_200:http://partner.example.com/');
    expect(resolved).not.toContain('url_probe:ai_crawler_blocked_403:https://partner.example.com/');
  });

  test('checkIndexedHttpUrlStatus requires valid 30d GSC data window and runs untruncated exact URL check', async () => {
    // Empty 30d window -> unknown (cannot claim resolved).
    const emptyDb: any = {
      select() {
        const chain: any = {
          from: () => chain,
          where: () => chain,
          groupBy: () => chain,
          limit: () => chain,
          then: (resolve: (rows: any[]) => unknown) => Promise.resolve([{ cnt: 0 }]).then(resolve),
        };
        return chain;
      },
    };
    const emptyRes = await checkIndexedHttpUrlStatus(
      6,
      'http://partner.example.com/old',
      emptyDb,
      new Date('2026-12-25T06:15:00Z'),
    );
    expect(emptyRes.status).toBe('unknown');

    // Valid 30d window and target URL absent -> ok, and runGscAnomalyChecks auto-resolves open issue.
    let gscPageCalls = 0;
    const resolved: string[] = [];
    const mockDb: any = {
      select(fields?: Record<string, unknown>) {
        let table = '';
        const chain: any = {
          from(t: Table) {
            table = getTableName(t);
            return chain;
          },
          innerJoin: () => chain,
          where: () => chain,
          groupBy: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          then(resolve: (rows: any[]) => unknown) {
            if (table === 'gsc_site_links') {
              return Promise.resolve([
                { id: 6, orgId: 'org_6', domain: 'partner.example.com' },
              ]).then(resolve);
            }
            if (table === 'ops_issues') {
              return Promise.resolve([
                { fingerprint: 'url_probe:gsc_http_url_indexed:http://partner.example.com/old' },
              ]).then(resolve);
            }
            if (table === 'gsc_daily_pages') {
              gscPageCalls += 1;
              if (fields && 'cnt' in fields) {
                return Promise.resolve([{ cnt: 42 }]).then(resolve);
              }
              return Promise.resolve([]).then(resolve);
            }
            return Promise.resolve([]).then(resolve);
          },
        };
        return chain;
      },
    };

    await runGscAnomalyChecks({
      db: mockDb,
      now: new Date('2026-12-25T06:15:00Z'),
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async (input) => {
        const url = String(input);
        if (url.startsWith('http://')) {
          return new Response('', {
            status: 301,
            headers: { location: 'https://partner.example.com/' },
          });
        }
        return new Response(
          '<html><head><link rel="canonical" href="https://partner.example.com/" /></head></html>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      },
      emitEventFn: async () => null,
      sendOpsAlertFn: async () => true,
      resolveIssueFn: async (_orgId, _siteId, fp) => {
        resolved.push(fp);
        return null;
      },
    });

    expect(gscPageCalls).toBeGreaterThanOrEqual(2);
    expect(resolved).toContain('url_probe:gsc_http_url_indexed:http://partner.example.com/old');
    expect(resolved).toContain('url_probe:url_plaintext_http_200:http://partner.example.com/');
    expect(resolved).toContain('url_probe:ai_crawler_blocked_403:https://partner.example.com/');
  });

  test('isUtilityOrAuthPathname exempts auth/utility routes without exempting public marketing pages', async () => {
    for (const p of [
      '/app/keys',
      '/app',
      '/en/login',
      '/zh-CN/dashboard/billing',
      '/pt-BR/settings/security',
      '/api/v1/health',
      '/oauth/callback',
      '/checkout',
      '/keys',
      '/reset-password',
    ]) {
      expect(isUtilityOrAuthPathname(p)).toBe(true);
    }
    for (const p of [
      '/',
      '/apps/',
      '/apps/support-escalations-for-jira/',
      '/en/application-guide',
      '/en/api-reference',
      '/en/docs',
      '/pricing',
      '/en/login-guide',
    ]) {
      expect(isUtilityOrAuthPathname(p)).toBe(false);
    }

    // probeKeyUrlHealth suppresses url_noindex_detected on /app/keys, keeps it on /apps/.
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const noindexHtml =
      '<html><head><meta name="robots" content="noindex, follow" /><link rel="canonical" href="https://to3d.app/app/keys" /></head></html>';
    const utilityProbe = await probeKeyUrlHealth('https://to3d.app/app/keys', {
      lookupFn: publicLookup,
      fetchFn: async () =>
        new Response(noindexHtml, { status: 200, headers: { 'content-type': 'text/html' } }),
    });
    expect(utilityProbe.anomalies.filter((a) => a.metric === 'url_noindex_detected')).toHaveLength(
      0,
    );

    const marketingProbe = await probeKeyUrlHealth('https://exampleorg.dev/apps/', {
      lookupFn: publicLookup,
      fetchFn: async () =>
        new Response(
          '<html><head><meta name="robots" content="noindex, follow" /><link rel="canonical" href="https://exampleorg.dev/apps/" /></head></html>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        ),
    });
    expect(marketingProbe.anomalies.map((a) => a.metric)).toEqual(['url_noindex_detected']);
  });

  test('detectIndexedHttpUrls suppresses low-click legacy http:// tails when live redirects to HTTPS and downgrades high-click tails to warning', async () => {
    const makeDb = (rows: Array<{ page: string; clicks: number; impressions: number }>): any => ({
      select() {
        const chain: any = {
          from: () => chain,
          where: () => chain,
          groupBy: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          then: (resolve: (r: any[]) => unknown) => Promise.resolve(rows).then(resolve),
        };
        return chain;
      },
    });
    const now = new Date('2026-12-26T00:00:00Z');
    const lowRows = [{ page: 'http://partner.example.com/', clicks: 4, impressions: 25 }];
    const highRows = [{ page: 'http://partner.example.com/', clicks: 30, impressions: 400 }];

    // Live redirects to HTTPS + low clicks -> suppressed.
    expect(
      await detectIndexedHttpUrls(6, 'partner.example.com', makeDb(lowRows), now, {
        urlRedirectsToHttps: async () => true,
      }),
    ).toHaveLength(0);

    // Live redirects to HTTPS + high clicks (>= 25) -> downgraded to warning.
    const highRedirect = await detectIndexedHttpUrls(
      6,
      'partner.example.com',
      makeDb(highRows),
      now,
      {
        urlRedirectsToHttps: async () => true,
      },
    );
    expect(highRedirect).toHaveLength(1);
    expect(highRedirect[0]!.severity).toBe('warning');
    expect(highRedirect[0]!.detail).toContain('redirects to HTTPS');

    // No live redirect -> stays critical even on low clicks.
    const noRedirect = await detectIndexedHttpUrls(6, 'partner.example.com', makeDb(lowRows), now, {
      urlRedirectsToHttps: async () => false,
    });
    expect(noRedirect).toHaveLength(1);
    expect(noRedirect[0]!.severity).toBe('critical');
  });

  test('runGscAnomalyChecks probes exact http:// URL (apex redirect does not mask subdomain 200) and keeps hot utility /login monitored for 500s', async () => {
    const resolved: string[] = [];
    const upserted: Array<{ fingerprint: string; severity: string }> = [];
    const mockDb: any = {
      select(fields?: Record<string, unknown>) {
        let table = '';
        const chain: any = {
          from(t: Table) {
            table = getTableName(t);
            return chain;
          },
          innerJoin: () => chain,
          where: () => chain,
          groupBy: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          then(resolve: (rows: any[]) => unknown) {
            if (table === 'gsc_site_links') {
              return Promise.resolve([{ id: 6, orgId: 'org_6', domain: 'example.com' }]).then(
                resolve,
              );
            }
            if (table === 'ops_issues') {
              return Promise.resolve([
                { fingerprint: 'url_probe:gsc_http_url_indexed:http://legacy.example.com/page' },
                { fingerprint: 'url_probe:url_noindex_detected:https://example.com/login' },
              ]).then(resolve);
            }
            if (table === 'gsc_daily_pages') {
              if (fields && 'cnt' in fields) {
                return Promise.resolve([{ cnt: 25 }]).then(resolve);
              }
              return Promise.resolve([
                { page: 'http://legacy.example.com/page', clicks: 4, impressions: 25 },
                { page: 'https://example.com/login', clicks: 50 },
                { page: 'https://example.com/account', clicks: 40 },
              ]).then(resolve);
            }
            return Promise.resolve([]).then(resolve);
          },
        };
        return chain;
      },
    };
    await runGscAnomalyChecks({
      db: mockDb,
      now: new Date('2026-12-26T00:00:00Z'),
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async (input) => {
        const url = String(input);
        if (url === 'http://example.com/') {
          return new Response('', { status: 301, headers: { location: 'https://example.com/' } });
        }
        if (url === 'http://legacy.example.com/page') {
          return new Response('<html>plaintext</html>', { status: 200 });
        }
        if (url === 'https://example.com/login') {
          return new Response(
            '<html><head><meta name="robots" content="noindex, follow" /></head></html>',
            { status: 200, headers: { 'content-type': 'text/html' } },
          );
        }
        if (url === 'https://example.com/account') {
          return new Response('Internal error', { status: 500 });
        }
        return new Response(
          '<html><head><link rel="canonical" href="https://example.com/" /></head></html>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      },
      emitEventFn: async () => null,
      sendOpsAlertFn: async () => true,
      upsertIssueFn: async (input) => {
        upserted.push({ fingerprint: input.fingerprint, severity: input.severity });
        return { issue: {} as any, action: 'created' };
      },
      resolveIssueFn: async (_orgId, _siteId, fp) => {
        resolved.push(fp);
        return null;
      },
    });
    // Apex 301 must NOT suppress or close subdomain http://legacy.example.com/page returning 200.
    expect(
      upserted.some(
        (u) =>
          u.fingerprint === 'url_probe:gsc_http_url_indexed:http://legacy.example.com/page' &&
          u.severity === 'critical',
      ),
    ).toBe(true);
    expect(resolved).not.toContain('url_probe:gsc_http_url_indexed:http://legacy.example.com/page');
    // Hot utility /login returning 200 with noindex auto-closes stale noindex issue.
    expect(resolved).toContain('url_probe:url_noindex_detected:https://example.com/login');
    // Hot utility /account returning 500 STILL triggers critical url_http_error.
    expect(
      upserted.some(
        (u) =>
          u.fingerprint === 'url_probe:url_http_error:https://example.com/account' &&
          u.severity === 'critical',
      ),
    ).toBe(true);
  });

  test('runGscAnomalyChecks auto-resolves low-click legacy gsc_http_url_indexed when live http:// redirects to HTTPS', async () => {
    const resolved: string[] = [];
    const mockDb: any = {
      select(fields?: Record<string, unknown>) {
        let table = '';
        const chain: any = {
          from(t: Table) {
            table = getTableName(t);
            return chain;
          },
          innerJoin: () => chain,
          where: () => chain,
          groupBy: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          then(resolve: (rows: any[]) => unknown) {
            if (table === 'gsc_site_links') {
              return Promise.resolve([
                { id: 6, orgId: 'org_6', domain: 'partner.example.com' },
              ]).then(resolve);
            }
            if (table === 'ops_issues') {
              return Promise.resolve([
                { fingerprint: 'url_probe:gsc_http_url_indexed:http://partner.example.com/' },
              ]).then(resolve);
            }
            if (table === 'gsc_daily_pages') {
              if (fields && 'cnt' in fields) {
                return Promise.resolve([{ cnt: 25 }]).then(resolve);
              }
              return Promise.resolve([
                { page: 'http://partner.example.com/', clicks: 4, impressions: 25 },
              ]).then(resolve);
            }
            return Promise.resolve([]).then(resolve);
          },
        };
        return chain;
      },
    };
    const upserted: string[] = [];
    await runGscAnomalyChecks({
      db: mockDb,
      now: new Date('2026-12-26T00:00:00Z'),
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async (input) => {
        const url = String(input);
        if (url.startsWith('http://')) {
          return new Response('', {
            status: 301,
            headers: { location: 'https://partner.example.com/' },
          });
        }
        return new Response(
          '<html><head><link rel="canonical" href="https://partner.example.com/" /></head></html>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      },
      emitEventFn: async () => null,
      sendOpsAlertFn: async () => true,
      upsertIssueFn: async (input) => {
        upserted.push(input.fingerprint);
        return { issue: {} as any, action: 'created' };
      },
      resolveIssueFn: async (_orgId, _siteId, fp) => {
        resolved.push(fp);
        return null;
      },
    });
    expect(upserted).not.toContain('url_probe:gsc_http_url_indexed:http://partner.example.com/');
    expect(resolved).toContain('url_probe:gsc_http_url_indexed:http://partner.example.com/');
  });

  test('probeKeyUrlHealth grades 404/410 using sitemap membership and preserves 5xx critical', async () => {
    const lookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

    const retired410 = await probeKeyUrlHealth('https://example.com/compare/old', {
      lookupFn,
      inSitemap: false,
      fetchFn: async () =>
        retiredRouteResponse(new Request('https://example.com/compare/old')) ??
        new Response('missing', { status: 500 }),
    });
    expect(retired410.http_status).toBe(410);
    expect(retired410.anomalies).toHaveLength(0);

    const retired404 = await probeKeyUrlHealth('https://example.com/tools/old', {
      lookupFn,
      inSitemap: false,
      fetchFn: async () => new Response('Not Found', { status: 404 }),
    });
    expect(retired404.anomalies).toHaveLength(1);
    expect(retired404.anomalies[0]?.metric).toBe('url_http_error');
    expect(retired404.anomalies[0]?.severity).toBe('warning');
    expect(retired404.anomalies[0]?.detail).toContain('not in sitemap');

    const sitemap404 = await probeKeyUrlHealth('https://example.com/pricing', {
      lookupFn,
      inSitemap: true,
      fetchFn: async () => new Response('Not Found', { status: 404 }),
    });
    expect(sitemap404.anomalies[0]?.severity).toBe('critical');

    const sitemap410 = await probeKeyUrlHealth('https://example.com/docs', {
      lookupFn,
      inSitemap: true,
      fetchFn: async () => new Response('Gone', { status: 410 }),
    });
    expect(sitemap410.anomalies[0]?.severity).toBe('critical');

    const server500 = await probeKeyUrlHealth('https://example.com/tools/old', {
      lookupFn,
      inSitemap: false,
      fetchFn: async () => new Response('Server Error', { status: 500 }),
    });
    expect(server500.anomalies[0]?.severity).toBe('critical');
  });

  test('runGscAnomalyChecks handles retired 410/404, filters 0-click pages, and alerts on sitemap 404', async () => {
    const probedUrls: string[] = [];
    const upserted: Array<{ fingerprint: string; severity: string }> = [];
    const resolved: string[] = [];
    const opsAlerts: Array<Record<string, unknown>> = [];

    const mockDb: any = {
      select() {
        let table = '';
        const chain: any = {
          from(t: Table) {
            table = getTableName(t);
            return chain;
          },
          innerJoin: () => chain,
          where: () => chain,
          groupBy: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          then(resolve: (rows: any[]) => unknown) {
            if (table === 'gsc_site_links') {
              return Promise.resolve([{ id: 15, orgId: 'org_15', domain: 'arcops.cc' }]).then(
                resolve,
              );
            }
            if (table === 'gsc_daily_totals') {
              return Promise.resolve([]).then(resolve);
            }
            if (table === 'gsc_daily_pages') {
              return Promise.resolve([
                { page: 'https://arcops.cc/compare/arcops-vs-ahrefs', clicks: 5 },
                { page: 'https://arcops.cc/tools/old', clicks: 3 },
                { page: 'https://arcops.cc/tools/zero-clicks', clicks: 0 },
              ]).then(resolve);
            }
            return Promise.resolve([]).then(resolve);
          },
        };
        return chain;
      },
    };

    await runGscAnomalyChecks({
      db: mockDb,
      now: new Date('2026-12-28T06:00:00Z'),
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async (input) => {
        const url = String(input);
        if (url.startsWith('http://')) {
          return new Response('', { status: 301, headers: { location: 'https://arcops.cc/' } });
        }
        if (url === 'https://arcops.cc/sitemap.xml') {
          return new Response('<urlset><url><loc>https://arcops.cc/pricing</loc></url></urlset>', {
            status: 200,
            headers: { 'content-type': 'application/xml' },
          });
        }
        probedUrls.push(url);
        if (url === 'https://arcops.cc/compare/arcops-vs-ahrefs') {
          return retiredRouteResponse(new Request(url)) ?? new Response('missing', { status: 500 });
        }
        if (url === 'https://arcops.cc/tools/old') {
          return new Response('Not Found', { status: 404 });
        }
        if (url === 'https://arcops.cc/pricing') {
          return new Response('Not Found', { status: 404 });
        }
        return new Response(
          '<html><head><link rel="canonical" href="https://arcops.cc/" /></head></html>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      },
      emitEventFn: async () => null,
      sendOpsAlertFn: async (input) => {
        opsAlerts.push(input as unknown as Record<string, unknown>);
        return true;
      },
      upsertIssueFn: async (input) => {
        upserted.push({ fingerprint: input.fingerprint, severity: input.severity });
        return { issue: {} as any, action: 'created' };
      },
      resolveIssueFn: async (_orgId, _siteId, fp) => {
        resolved.push(fp);
        return null;
      },
    });

    // 0-click historical page is filtered out.
    expect(probedUrls).not.toContain('https://arcops.cc/tools/zero-clicks');

    // Retired 410 (with X-Robots-Tag: noindex) absent from complete sitemap auto-resolves
    // both HTTP and noindex issues and produces no issue or P1 alert.
    expect(resolved).toContain(
      'url_probe:url_http_error:https://arcops.cc/compare/arcops-vs-ahrefs',
    );
    expect(resolved).toContain(
      'url_probe:url_noindex_detected:https://arcops.cc/compare/arcops-vs-ahrefs',
    );
    expect(
      upserted.some((u) => u.fingerprint.endsWith(':https://arcops.cc/compare/arcops-vs-ahrefs')),
    ).toBe(false);

    // Retired 404 absent from complete sitemap is downgraded to warning (no P1 alert).
    expect(upserted).toContainEqual({
      fingerprint: 'url_probe:url_http_error:https://arcops.cc/tools/old',
      severity: 'warning',
    });

    // Live sitemap URL returning 404 still triggers critical issue and P1 alert.
    expect(upserted).toContainEqual({
      fingerprint: 'url_probe:url_http_error:https://arcops.cc/pricing',
      severity: 'critical',
    });
    expect(opsAlerts).toHaveLength(1);
    expect(opsAlerts[0]?.scopeKey).toBe('https://arcops.cc/pricing');
  });

  test('runGscAnomalyChecks treats truncated or partial sitemaps as incomplete (keeps 404/410 critical)', async () => {
    const buildMockDb = (pages: Array<{ page: string; clicks: number }>): any => ({
      select() {
        let table = '';
        const chain: any = {
          from(t: Table) {
            table = getTableName(t);
            return chain;
          },
          innerJoin: () => chain,
          where: () => chain,
          groupBy: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          then(resolve: (rows: any[]) => unknown) {
            if (table === 'gsc_site_links') {
              return Promise.resolve([{ id: 42, orgId: 'org_42', domain: 'bigsite.test' }]).then(
                resolve,
              );
            }
            if (table === 'gsc_daily_totals') {
              return Promise.resolve([]).then(resolve);
            }
            if (table === 'gsc_daily_pages') {
              return Promise.resolve(pages).then(resolve);
            }
            return Promise.resolve([]).then(resolve);
          },
        };
        return chain;
      },
    });

    // Case 1: 2001 URLs in sitemap; the 2001st URL (beyond maxUrls=2000) returns 410 -> stays critical.
    const largeSitemapXml =
      '<urlset>' +
      Array.from(
        { length: 2001 },
        (_, i) => `<url><loc>https://bigsite.test/p/${i + 1}</loc></url>`,
      ).join('') +
      '</urlset>';
    const upsertedLarge: Array<{ fingerprint: string; severity: string }> = [];
    const resolvedLarge: string[] = [];
    const alertsLarge: Array<Record<string, unknown>> = [];

    await runGscAnomalyChecks({
      db: buildMockDb([{ page: 'https://bigsite.test/p/2001', clicks: 12 }]),
      now: new Date('2026-12-28T06:00:00Z'),
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async (input) => {
        const url = String(input);
        if (url.startsWith('http://')) {
          return new Response('', {
            status: 301,
            headers: { location: 'https://bigsite.test/' },
          });
        }
        if (url === 'https://bigsite.test/sitemap.xml') {
          return new Response(largeSitemapXml, {
            status: 200,
            headers: { 'content-type': 'application/xml' },
          });
        }
        if (url === 'https://bigsite.test/p/2001') {
          return new Response('Gone', { status: 410 });
        }
        return new Response(
          '<html><head><link rel="canonical" href="https://bigsite.test/" /></head></html>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      },
      emitEventFn: async () => null,
      sendOpsAlertFn: async (input) => {
        alertsLarge.push(input as unknown as Record<string, unknown>);
        return true;
      },
      upsertIssueFn: async (input) => {
        upsertedLarge.push({ fingerprint: input.fingerprint, severity: input.severity });
        return { issue: {} as any, action: 'created' };
      },
      resolveIssueFn: async (_orgId, _siteId, fp) => {
        resolvedLarge.push(fp);
        return null;
      },
    });

    expect(upsertedLarge).toContainEqual({
      fingerprint: 'url_probe:url_http_error:https://bigsite.test/p/2001',
      severity: 'critical',
    });
    expect(resolvedLarge).not.toContain('url_probe:url_http_error:https://bigsite.test/p/2001');
    expect(alertsLarge.some((a) => a.scopeKey === 'https://bigsite.test/p/2001')).toBe(true);

    // Case 2: sitemap index where 1 child fails -> unlisted 410/404 stay critical.
    const upsertedPartial: Array<{ fingerprint: string; severity: string }> = [];
    const resolvedPartial: string[] = [];
    const alertsPartial: Array<Record<string, unknown>> = [];

    await runGscAnomalyChecks({
      db: buildMockDb([
        { page: 'https://bigsite.test/unlisted-410', clicks: 9 },
        { page: 'https://bigsite.test/unlisted-404', clicks: 7 },
      ]),
      now: new Date('2026-12-28T06:00:00Z'),
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async (input) => {
        const url = String(input);
        if (url.startsWith('http://')) {
          return new Response('', {
            status: 301,
            headers: { location: 'https://bigsite.test/' },
          });
        }
        if (url === 'https://bigsite.test/sitemap.xml') {
          return new Response(
            '<sitemapindex><sitemap><loc>https://bigsite.test/sm-1.xml</loc></sitemap><sitemap><loc>https://bigsite.test/sm-2.xml</loc></sitemap></sitemapindex>',
            { status: 200, headers: { 'content-type': 'application/xml' } },
          );
        }
        if (url === 'https://bigsite.test/sm-1.xml') {
          return new Response('<urlset><url><loc>https://bigsite.test/live</loc></url></urlset>', {
            status: 200,
            headers: { 'content-type': 'application/xml' },
          });
        }
        if (url === 'https://bigsite.test/sm-2.xml') {
          return new Response('Upstream error', { status: 500 });
        }
        if (url === 'https://bigsite.test/unlisted-410') {
          return new Response('Gone', { status: 410 });
        }
        if (url === 'https://bigsite.test/unlisted-404') {
          return new Response('Not Found', { status: 404 });
        }
        return new Response(
          '<html><head><link rel="canonical" href="https://bigsite.test/" /></head></html>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      },
      emitEventFn: async () => null,
      sendOpsAlertFn: async (input) => {
        alertsPartial.push(input as unknown as Record<string, unknown>);
        return true;
      },
      upsertIssueFn: async (input) => {
        upsertedPartial.push({ fingerprint: input.fingerprint, severity: input.severity });
        return { issue: {} as any, action: 'created' };
      },
      resolveIssueFn: async (_orgId, _siteId, fp) => {
        resolvedPartial.push(fp);
        return null;
      },
    });

    expect(upsertedPartial).toContainEqual({
      fingerprint: 'url_probe:url_http_error:https://bigsite.test/unlisted-410',
      severity: 'critical',
    });
    expect(upsertedPartial).toContainEqual({
      fingerprint: 'url_probe:url_http_error:https://bigsite.test/unlisted-404',
      severity: 'critical',
    });
    expect(resolvedPartial).not.toContain(
      'url_probe:url_http_error:https://bigsite.test/unlisted-410',
    );
    expect(alertsPartial.some((a) => a.scopeKey === 'https://bigsite.test/unlisted-410')).toBe(
      true,
    );
    expect(alertsPartial.some((a) => a.scopeKey === 'https://bigsite.test/unlisted-404')).toBe(
      true,
    );

    // Case 3: sitemap index where 1 child returns HTTP 200 HTML error page (unparseable) -> stays critical.
    const upsertedHtmlChild: Array<{ fingerprint: string; severity: string }> = [];
    const resolvedHtmlChild: string[] = [];
    const alertsHtmlChild: Array<Record<string, unknown>> = [];

    await runGscAnomalyChecks({
      db: buildMockDb([
        { page: 'https://bigsite.test/html-child-410', clicks: 9 },
        { page: 'https://bigsite.test/html-child-404', clicks: 7 },
      ]),
      now: new Date('2026-12-28T06:00:00Z'),
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async (input) => {
        const url = String(input);
        if (url.startsWith('http://')) {
          return new Response('', {
            status: 301,
            headers: { location: 'https://bigsite.test/' },
          });
        }
        if (url === 'https://bigsite.test/sitemap.xml') {
          return new Response(
            '<sitemapindex><sitemap><loc>https://bigsite.test/sm-1.xml</loc></sitemap><sitemap><loc>https://bigsite.test/sm-2.xml</loc></sitemap></sitemapindex>',
            { status: 200, headers: { 'content-type': 'application/xml' } },
          );
        }
        if (url === 'https://bigsite.test/sm-1.xml') {
          return new Response('<urlset><url><loc>https://bigsite.test/live</loc></url></urlset>', {
            status: 200,
            headers: { 'content-type': 'application/xml' },
          });
        }
        if (url === 'https://bigsite.test/sm-2.xml') {
          return new Response('<html><body>Upstream Error</body></html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        }
        if (url === 'https://bigsite.test/html-child-410') {
          return new Response('Gone', { status: 410 });
        }
        if (url === 'https://bigsite.test/html-child-404') {
          return new Response('Not Found', { status: 404 });
        }
        return new Response(
          '<html><head><link rel="canonical" href="https://bigsite.test/" /></head></html>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      },
      emitEventFn: async () => null,
      sendOpsAlertFn: async (input) => {
        alertsHtmlChild.push(input as unknown as Record<string, unknown>);
        return true;
      },
      upsertIssueFn: async (input) => {
        upsertedHtmlChild.push({ fingerprint: input.fingerprint, severity: input.severity });
        return { issue: {} as any, action: 'created' };
      },
      resolveIssueFn: async (_orgId, _siteId, fp) => {
        resolvedHtmlChild.push(fp);
        return null;
      },
    });

    expect(upsertedHtmlChild).toContainEqual({
      fingerprint: 'url_probe:url_http_error:https://bigsite.test/html-child-410',
      severity: 'critical',
    });
    expect(upsertedHtmlChild).toContainEqual({
      fingerprint: 'url_probe:url_http_error:https://bigsite.test/html-child-404',
      severity: 'critical',
    });
    expect(resolvedHtmlChild).not.toContain(
      'url_probe:url_http_error:https://bigsite.test/html-child-410',
    );
    expect(alertsHtmlChild.some((a) => a.scopeKey === 'https://bigsite.test/html-child-410')).toBe(
      true,
    );
    expect(alertsHtmlChild.some((a) => a.scopeKey === 'https://bigsite.test/html-child-404')).toBe(
      true,
    );
  });
});
