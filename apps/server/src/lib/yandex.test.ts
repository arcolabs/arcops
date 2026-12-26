import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import type { YandexCachedSnapshot } from '@/db/schema';

process.env.DATABASE_URL ||= 'postgres://127.0.0.1:5432/yandex_unit_test';
const {
  fetchLiveYandexSnapshotForRoute,
  markYandexConnectionReconnectRequired,
  normalizeYandexHost,
  normalizeYandexHosts,
  parseYandexDiagnostics,
  parseYandexHistory,
  parseYandexPopularQueries,
  parseYandexQuota,
  parseYandexSummary,
  resolveYandexCalendarWindows,
  syncYandexSiteProblemsForOpsIssues,
  yandexFetchJson,
  yandexHostMatchesDomain,
  YandexIntegrationError,
  yandexPropertyUid,
} = await import('./yandex');
import type { YandexRouteRow } from './yandex';
const { currentCiphertextKeyId, encrypt, resetCryptoForTests } = await import('./crypto');

const TEST_ENCRYPTION_KEY = 'a'.repeat(64);
const TEST_FINGERPRINT_KEY = 'b'.repeat(64);

let prevEncryptionKey: string | undefined;
let prevFingerprintKey: string | undefined;

beforeEach(() => {
  prevEncryptionKey = process.env.ENCRYPTION_KEY;
  prevFingerprintKey = process.env.PROVIDER_FINGERPRINT_KEY;
  process.env.ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;
  process.env.PROVIDER_FINGERPRINT_KEY = TEST_FINGERPRINT_KEY;
  resetCryptoForTests();
});

afterEach(() => {
  if (prevEncryptionKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = prevEncryptionKey;
  if (prevFingerprintKey === undefined) delete process.env.PROVIDER_FINGERPRINT_KEY;
  else process.env.PROVIDER_FINGERPRINT_KEY = prevFingerprintKey;
  resetCryptoForTests();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('Yandex Webmaster helpers & parsers', () => {
  it('matches Yandex host IDs and URLs to site domains', () => {
    expect(normalizeYandexHost('https:partner.example.com:443')).toBe('partner.example.com');
    expect(normalizeYandexHost('https://www.partner.example.com/')).toBe('partner.example.com');
    expect(yandexHostMatchesDomain('https:partner.example.com:443', 'partner.example.com')).toBe(
      true,
    );
    expect(yandexHostMatchesDomain('https://www.partner.example.com/', 'partner.example.com')).toBe(
      true,
    );
    expect(yandexHostMatchesDomain('https:www.example.com:443', 'www.example.com')).toBe(true);
    expect(yandexHostMatchesDomain('https:example.com:443', 'www.example.com')).toBe(true);
    expect(yandexHostMatchesDomain('http:sub.partner.example.com:80', 'partner.example.com')).toBe(
      false,
    );
    expect(yandexHostMatchesDomain('', 'partner.example.com')).toBe(false);
  });

  it('derives deterministic opaque property UIDs', () => {
    const uid1 = yandexPropertyUid('https:partner.example.com:443');
    const uid2 = yandexPropertyUid('https:partner.example.com:443');
    const uid3 = yandexPropertyUid('https:exampleco.example.com:443');
    expect(uid1).toMatch(/^yp_[a-f0-9]{32}$/);
    expect(uid1).toBe(uid2);
    expect(uid1).not.toBe(uid3);
  });

  it('filters verified Yandex hosts', () => {
    const hosts = normalizeYandexHosts({
      hosts: [
        {
          host_id: 'https:partner.example.com:443',
          unicode_host_url: 'https://partner.example.com/',
          verified: true,
          host_data_status: 'INDEXED',
        },
        {
          host_id: 'https:unverified.ai:443',
          unicode_host_url: 'https://unverified.ai/',
          verified: false,
        },
      ],
    });
    expect(hosts).toEqual([
      {
        hostId: 'https:partner.example.com:443',
        hostUrl: 'https://partner.example.com/',
        verified: true,
        dataStatus: 'INDEXED',
      },
    ]);
  });

  it('parses summary, diagnostics, history, popular queries, and quota payloads', () => {
    expect(
      parseYandexSummary({
        sqi: 140,
        searchable_pages_count: 512,
        excluded_pages_count: 9,
        site_problems: { FATAL: 1, CRITICAL: 2 },
      }),
    ).toEqual({
      sqi: 140,
      searchablePagesCount: 512,
      excludedPagesCount: 9,
      problemCounts: { FATAL: 1, CRITICAL: 2 },
    });

    const diag = parseYandexDiagnostics({
      problems: {
        ROBOTS_TXT_UNAVAILABLE: {
          severity: 'FATAL',
          state: 'PRESENT',
          last_state_update: '2026-12-10T00:00:00Z',
        },
        SITEMAP_ERROR: { severity: 'CRITICAL', state: 'PRESENT' },
        RESOLVED_ONE: { severity: 'FATAL', state: 'ABSENT' },
        NO_H1: { severity: 'RECOMMENDATION', state: 'PRESENT' },
      },
    });
    expect(diag.map((d) => [d.severity, d.type])).toEqual([
      ['FATAL', 'ROBOTS_TXT_UNAVAILABLE'],
      ['CRITICAL', 'SITEMAP_ERROR'],
      ['RECOMMENDATION', 'NO_H1'],
    ]);

    const history = parseYandexHistory({
      indicators: {
        TOTAL_SHOWS: [
          { date: '2026-12-02T00:00:00+03:00', value: 200 },
          { date: '2026-12-01', value: 100 },
        ],
        TOTAL_CLICKS: [
          { date: '2026-12-01', value: 10 },
          { date: '2026-12-02', value: 40 },
        ],
        AVG_SHOW_POSITION: [
          { date: '2026-12-01', value: 8.5 },
          { date: '2026-12-02', value: 5.0 },
        ],
      },
    });
    expect(history).toEqual([
      { date: '2026-12-01', clicks: 10, impressions: 100, ctr: 0.1, position: 8.5 },
      { date: '2026-12-02', clicks: 40, impressions: 200, ctr: 0.2, position: 5 },
    ]);

    const queries = parseYandexPopularQueries({
      queries: [
        {
          query_text: 'ai video api',
          indicators: { TOTAL_CLICKS: 12, TOTAL_SHOWS: 240, AVG_SHOW_POSITION: 4.1 },
        },
        {
          query_text: 'seedance api',
          indicators: { TOTAL_CLICKS: 30, TOTAL_SHOWS: 300, AVG_CLICK_POSITION: 2.5 },
        },
      ],
    });
    expect(queries[0]).toEqual({
      query: 'seedance api',
      clicks: 30,
      impressions: 300,
      ctr: 0.1,
      position: 2.5,
    });
    expect(queries[1]?.query).toBe('ai video api');

    expect(parseYandexQuota({ daily_quota: 50, quota_remainder: 42 })).toEqual({
      dailyQuota: 50,
      quotaRemainder: 42,
    });
  });

  it('enforces OAuth header and maps 401/403/429 responses cleanly', async () => {
    let seenAuth = '';
    let seenRedirect = '';
    const okFetch = (async (_url: unknown, init?: RequestInit) => {
      seenAuth = new Headers(init?.headers).get('Authorization') ?? '';
      seenRedirect = String(init?.redirect ?? '');
      return jsonResponse({ user_id: 998877 });
    }) as unknown as typeof fetch;

    const ok = await yandexFetchJson('/user', 'tok_123', { fetchImpl: okFetch });
    expect(ok).toEqual({ user_id: 998877 });
    expect(seenAuth).toBe('OAuth tok_123');
    expect(seenRedirect).toBe('error');

    await expect(
      yandexFetchJson('/user', 'bad_tok', {
        authErrorMode: 'connect',
        fetchImpl: (async () =>
          jsonResponse({ error: 'unauthorized' }, 401)) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'credential_invalid', httpStatus: 400 });

    await expect(
      yandexFetchJson('/user/1/hosts', 'expired_tok', {
        fetchImpl: (async () =>
          jsonResponse({ error: 'unauthorized' }, 401)) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'grant_reconnect_required', httpStatus: 409 });

    await expect(
      yandexFetchJson('/user/1/hosts', 'scoped_tok', {
        fetchImpl: (async () =>
          jsonResponse({ error: 'forbidden' }, 403)) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'credential_invalid', httpStatus: 400 });

    let capturedErr: unknown;
    try {
      await yandexFetchJson('/user/1/hosts', 'tok', {
        fetchImpl: (async () => jsonResponse({}, 429)) as unknown as typeof fetch,
      });
    } catch (err) {
      capturedErr = err;
    }
    expect(capturedErr).toBeInstanceOf(YandexIntegrationError);
    if (!(capturedErr instanceof YandexIntegrationError)) {
      throw new Error('Expected YandexIntegrationError');
    }
    expect(capturedErr.rateLimited).toBe(true);
    expect(capturedErr.httpStatus).toBe(429);
  });

  it('syncs FATAL/CRITICAL diagnostics into ops_issues and auto-resolves cleared problems', async () => {
    const upserts: Array<{ kind: string; severity: string; fingerprint: string }> = [];
    const resolves: string[] = [];

    const mockDb = {
      select: () => ({
        from: () => ({
          where: async () => [
            { fingerprint: 'yandex_problem:6:SSL_EXPIRED' },
            { fingerprint: 'yandex_problem:6:ROBOTS_TXT_UNAVAILABLE' },
          ],
        }),
      }),
    } as any;

    const out = await syncYandexSiteProblemsForOpsIssues({
      siteId: 6,
      orgId: 'org_test',
      siteDomain: 'partner.example.com',
      problems: [
        { type: 'ROBOTS_TXT_UNAVAILABLE', severity: 'FATAL', state: 'PRESENT' },
        { type: 'SITEMAP_TIMEOUT', severity: 'CRITICAL', state: 'PRESENT' },
        { type: 'MINOR_META', severity: 'RECOMMENDATION', state: 'PRESENT' },
      ],
      db: mockDb,
      upsertIssueFn: async (input) => {
        upserts.push({
          kind: input.kind,
          severity: input.severity,
          fingerprint: input.fingerprint,
        });
        return { action: 'created', issue: {} as any };
      },
      resolveIssueFn: async (_orgId, _siteId, fp) => {
        resolves.push(fp);
        return {} as any;
      },
    });

    expect(out).toEqual({ upserted: 2, resolved: 1 });
    expect(upserts).toEqual([
      {
        kind: 'yandex_site_problem',
        severity: 'critical',
        fingerprint: 'yandex_problem:6:ROBOTS_TXT_UNAVAILABLE',
      },
      {
        kind: 'yandex_site_problem',
        severity: 'warning',
        fingerprint: 'yandex_problem:6:SITEMAP_TIMEOUT',
      },
    ]);
    expect(resolves).toEqual(['yandex_problem:6:SSL_EXPIRED']);
  });

  it('falls back to cached snapshot when Yandex returns HTTP 429', async () => {
    const cachedSnapshot: YandexCachedSnapshot = {
      fetchedAt: '2026-12-01T00:00:00.000Z',
      fromDt: '2026-12-01',
      toDt: '2026-12-10',
      summary: {
        sqi: 90,
        searchablePagesCount: 100,
        excludedPagesCount: 2,
        problemCounts: {},
      },
      problems: [],
      currentTotals: { clicks: 55, impressions: 500, ctr: 0.11, position: 6.2 },
      previousTotals: { clicks: 40, impressions: 450, ctr: 0.088, position: 7.0 },
      daily: [{ date: '2026-12-10', clicks: 10, impressions: 100, ctr: 0.1, position: 6 }],
      previousDaily: [{ date: '2026-11-30', clicks: 8, impressions: 90, ctr: 8 / 90, position: 7 }],
      queries: [],
      quota: { dailyQuota: 30, quotaRemainder: 30 },
    };
    const route: YandexRouteRow = {
      siteId: 6,
      orgId: 'org_test',
      siteDomain: 'partner.example.com',
      bindingId: 1,
      bindingVersion: 1,
      yandexHostId: 'https:partner.example.com:443',
      yandexHostUrl: 'https://partner.example.com/',
      snapshotJson: cachedSnapshot,
      lastSyncAt: new Date('2026-12-01T00:00:00.000Z'),
      connectionId: 1,
      connectionUid: 'ydx_conn_test',
      credentialVersion: 1,
      encryptedCredentials: encrypt(
        JSON.stringify({
          authMode: 'api_token',
          accessToken: 'tok_live',
          yandexUserId: '12345',
          tokenType: 'OAuth',
          scope: ['webmaster:hostinfo', 'webmaster:verify'],
        }),
      ),
      ciphertextKeyId: currentCiphertextKeyId(),
      connectionStatus: 'active',
    };

    const result = await fetchLiveYandexSnapshotForRoute(
      route,
      {
        current: { fromDt: '2026-12-01T00:00:00.000Z', toDt: '2026-12-10T23:59:59.000Z' },
        previous: { fromDt: '2026-11-21T00:00:00.000Z', toDt: '2026-11-30T23:59:59.000Z' },
      },
      {
        fetchImpl: (async () => jsonResponse({}, 429)) as unknown as typeof fetch,
      },
    );

    expect(result.stale).toBe(true);
    expect(result.cached).toBe(true);
    expect(result.previousFromDt).toBe('2026-11-21');
    expect(result.previousToDt).toBe('2026-11-30');
    expect(result.currentTotals.clicks).toBe(55);
    expect(result.previousDaily).toEqual([
      { date: '2026-11-30', clicks: 8, impressions: 90, ctr: 8 / 90, position: 7 },
    ]);
  });

  it('aggregates live Yandex Webmaster endpoints and persists snapshot cleanly', async () => {
    let persistedSnapshot: YandexCachedSnapshot | null = null;
    const mockDb = {
      update: () => ({
        set: (vals: Record<string, unknown>) => ({
          where: async () => {
            if ('snapshotJson' in vals) {
              persistedSnapshot = vals.snapshotJson as YandexCachedSnapshot;
            }
            return [];
          },
        }),
      }),
      select: () => ({
        from: () => ({
          where: async () => [],
        }),
      }),
      insert: () => ({
        values: () => ({
          returning: async () => [],
        }),
      }),
    } as any;

    const route: YandexRouteRow = {
      siteId: 6,
      orgId: 'org_test',
      siteDomain: 'partner.example.com',
      bindingId: 1,
      bindingVersion: 1,
      yandexHostId: 'https:partner.example.com:443',
      yandexHostUrl: 'https://partner.example.com/',
      snapshotJson: null,
      lastSyncAt: null,
      connectionId: 1,
      connectionUid: 'ydx_conn_test',
      credentialVersion: 1,
      encryptedCredentials: encrypt(
        JSON.stringify({
          authMode: 'api_token',
          accessToken: 'tok_live',
          yandexUserId: '12345',
          tokenType: 'OAuth',
          scope: ['webmaster:hostinfo', 'webmaster:verify'],
        }),
      ),
      ciphertextKeyId: currentCiphertextKeyId(),
      connectionStatus: 'active',
    };

    const mockFetch = (async (input: unknown) => {
      const url = String(input);
      if (url.endsWith('/summary')) {
        return jsonResponse({
          sqi: 180,
          searchable_pages_count: 300,
          excluded_pages_count: 5,
          site_problems: { POSSIBLE_PROBLEM: 1 },
        });
      }
      if (url.endsWith('/diagnostics')) {
        return jsonResponse({
          problems: {
            SLOW_SERVER_RESPONSE: { severity: 'POSSIBLE_PROBLEM', state: 'PRESENT' },
          },
        });
      }
      if (url.includes('/search-queries/all/history')) {
        return jsonResponse({
          indicators: {
            TOTAL_CLICKS: [
              { date: '2026-11-25', value: 5 },
              { date: '2026-12-05', value: 25 },
            ],
            TOTAL_SHOWS: [
              { date: '2026-11-25', value: 100 },
              { date: '2026-12-05', value: 250 },
            ],
            AVG_SHOW_POSITION: [
              { date: '2026-11-25', value: 9.0 },
              { date: '2026-12-05', value: 4.0 },
            ],
          },
        });
      }
      if (url.includes('/search-queries/popular')) {
        return jsonResponse({
          queries: [
            {
              query_text: 'exampleapp video api',
              indicators: { TOTAL_CLICKS: 25, TOTAL_SHOWS: 250, AVG_SHOW_POSITION: 4.0 },
            },
          ],
        });
      }
      if (url.endsWith('/recrawl/quota')) {
        return jsonResponse({ daily_quota: 40, quota_remainder: 38 });
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const snapshot = await fetchLiveYandexSnapshotForRoute(
      route,
      {
        current: { fromDt: '2026-12-01T00:00:00.000Z', toDt: '2026-12-10T23:59:59.000Z' },
        previous: { fromDt: '2026-11-21T00:00:00.000Z', toDt: '2026-11-30T23:59:59.000Z' },
      },
      { fetchImpl: mockFetch, db: mockDb },
    );

    expect(snapshot.stale).toBe(false);
    expect(snapshot.cached).toBe(false);
    expect(snapshot.summary.sqi).toBe(180);
    expect(snapshot.currentTotals).toEqual({ clicks: 25, impressions: 250, ctr: 0.1, position: 4 });
    expect(snapshot.previousTotals.clicks).toBe(5);
    expect(snapshot.previousFromDt).toBe('2026-11-21');
    expect(snapshot.previousToDt).toBe('2026-11-30');
    expect(snapshot.previousDaily).toEqual([
      { date: '2026-11-25', clicks: 5, impressions: 100, ctr: 0.05, position: 9 },
    ]);
    expect(snapshot.queries[0]?.query).toBe('exampleapp video api');
    expect(snapshot.quota).toEqual({ dailyQuota: 40, quotaRemainder: 38 });
    expect(persistedSnapshot).not.toBeNull();
    expect(persistedSnapshot!.previousFromDt).toBe('2026-11-21');
    expect(persistedSnapshot!.previousToDt).toBe('2026-11-30');
    expect(persistedSnapshot!.previousDaily).toEqual(snapshot.previousDaily);
  });

  it('derives disjoint equal-length pure YYYY-MM-DD calendar windows without UTC day shift', () => {
    // 2026-12-11T03:00:00Z in America/Los_Angeles (offset 480 min) is still 2026-12-10 locally.
    const tzWin = resolveYandexCalendarWindows(
      { period: '7d', tz: '480' },
      new Date('2026-12-11T03:00:00.000Z'),
    );
    expect(tzWin.current).toEqual({ fromDt: '2026-12-04', toDt: '2026-12-10' });
    expect(tzWin.previous).toEqual({ fromDt: '2026-11-27', toDt: '2026-12-03' });

    const explicitWin = resolveYandexCalendarWindows({
      from: '2026-11-01',
      to: '2026-11-10',
    });
    expect(explicitWin.current).toEqual({ fromDt: '2026-11-01', toDt: '2026-11-10' });
    expect(explicitWin.previous).toEqual({ fromDt: '2026-10-22', toDt: '2026-10-31' });
  });

  it('does not overwrite cached snapshot or set lastSyncAt when history fails', async () => {
    const dbUpdates: Array<Record<string, unknown>> = [];
    const mockDb = {
      update: () => ({
        set: (vals: Record<string, unknown>) => ({
          where: async () => {
            dbUpdates.push(vals);
            return [];
          },
        }),
      }),
      select: () => ({ from: () => ({ where: async () => [] }) }),
      insert: () => ({ values: () => ({ returning: async () => [] }) }),
    } as any;

    const cachedSnapshot: YandexCachedSnapshot = {
      fetchedAt: '2026-12-01T00:00:00.000Z',
      fromDt: '2026-12-01',
      toDt: '2026-12-10',
      summary: { sqi: 120, searchablePagesCount: 200, excludedPagesCount: 1, problemCounts: {} },
      problems: [],
      currentTotals: { clicks: 88, impressions: 900, ctr: 0.0977, position: 4.5 },
      previousTotals: { clicks: 70, impressions: 800, ctr: 0.0875, position: 5.0 },
      daily: [{ date: '2026-12-05', clicks: 88, impressions: 900, ctr: 0.0977, position: 4.5 }],
      queries: [],
      quota: { dailyQuota: 30, quotaRemainder: 29 },
    };

    const baseRoute: YandexRouteRow = {
      siteId: 6,
      orgId: 'org_test',
      siteDomain: 'partner.example.com',
      bindingId: 1,
      bindingVersion: 1,
      yandexHostId: 'https:partner.example.com:443',
      yandexHostUrl: 'https://partner.example.com/',
      snapshotJson: cachedSnapshot,
      lastSyncAt: new Date('2026-12-01T00:00:00.000Z'),
      connectionId: 1,
      connectionUid: 'ydx_conn_test',
      credentialVersion: 1,
      encryptedCredentials: encrypt(
        JSON.stringify({
          authMode: 'api_token',
          accessToken: 'tok_live',
          yandexUserId: '12345',
          tokenType: 'OAuth',
          scope: ['webmaster:hostinfo', 'webmaster:verify'],
        }),
      ),
      ciphertextKeyId: currentCiphertextKeyId(),
      connectionStatus: 'active',
    };

    const mockFetchHistoryFails = (async (input: unknown) => {
      const url = String(input);
      if (url.endsWith('/summary')) {
        return jsonResponse({ sqi: 120, searchable_pages_count: 200, excluded_pages_count: 1 });
      }
      if (url.includes('/search-queries/all/history')) {
        return jsonResponse({ error: 'upstream down' }, 502);
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const withMatchingCache = await fetchLiveYandexSnapshotForRoute(
      baseRoute,
      {
        current: { fromDt: '2026-12-01', toDt: '2026-12-10' },
        previous: { fromDt: '2026-11-21', toDt: '2026-11-30' },
      },
      { fetchImpl: mockFetchHistoryFails, db: mockDb },
    );

    expect(withMatchingCache.trafficAvailable).toBe(true);
    expect(withMatchingCache.stale).toBe(true);
    expect(withMatchingCache.cached).toBe(true);
    expect(withMatchingCache.currentTotals.clicks).toBe(88);
    expect(withMatchingCache.previousDaily).toEqual([]);
    expect(dbUpdates.some((u) => 'snapshotJson' in u || 'lastSyncAt' in u)).toBe(false);
    expect(dbUpdates.some((u) => u.lastHealthStatus === 'fail')).toBe(true);

    const noCacheResult = await fetchLiveYandexSnapshotForRoute(
      { ...baseRoute, snapshotJson: null },
      {
        current: { fromDt: '2026-12-01', toDt: '2026-12-10' },
        previous: { fromDt: '2026-11-21', toDt: '2026-11-30' },
      },
      { fetchImpl: mockFetchHistoryFails, db: mockDb },
    );

    expect(noCacheResult.trafficAvailable).toBe(false);
    expect(noCacheResult.stale).toBe(true);
    expect(noCacheResult.cached).toBe(false);
  });

  it('returns diagnosticsAvailable=false and diagnosticsSync=null when diagnostics fail', async () => {
    let queriedOpsIssues = false;
    const mockDb = {
      update: () => ({
        set: () => ({
          where: async () => [],
        }),
      }),
      select: () => ({
        from: () => ({
          where: async () => {
            queriedOpsIssues = true;
            return [];
          },
        }),
      }),
      insert: () => ({ values: () => ({ returning: async () => [] }) }),
    } as any;

    const route: YandexRouteRow = {
      siteId: 6,
      orgId: 'org_test',
      siteDomain: 'partner.example.com',
      bindingId: 1,
      bindingVersion: 1,
      yandexHostId: 'https:partner.example.com:443',
      yandexHostUrl: 'https://partner.example.com/',
      snapshotJson: null,
      lastSyncAt: null,
      connectionId: 1,
      connectionUid: 'ydx_conn_test',
      credentialVersion: 1,
      encryptedCredentials: encrypt(
        JSON.stringify({
          authMode: 'api_token',
          accessToken: 'tok_live',
          yandexUserId: '12345',
          tokenType: 'OAuth',
          scope: ['webmaster:hostinfo', 'webmaster:verify'],
        }),
      ),
      ciphertextKeyId: currentCiphertextKeyId(),
      connectionStatus: 'active',
    };

    const mockFetchDiagFails = (async (input: unknown) => {
      const url = String(input);
      if (url.endsWith('/summary')) {
        return jsonResponse({ sqi: 180, searchable_pages_count: 300, excluded_pages_count: 5 });
      }
      if (url.endsWith('/diagnostics')) {
        return jsonResponse({}, 503);
      }
      if (url.includes('/search-queries/all/history')) {
        return jsonResponse({
          indicators: {
            TOTAL_CLICKS: [{ date: '2026-12-05', value: 12 }],
            TOTAL_SHOWS: [{ date: '2026-12-05', value: 120 }],
            AVG_SHOW_POSITION: [{ date: '2026-12-05', value: 4.0 }],
          },
        });
      }
      if (url.includes('/search-queries/popular')) {
        return jsonResponse({ queries: [] });
      }
      if (url.endsWith('/recrawl/quota')) {
        return jsonResponse({ daily_quota: 40, quota_remainder: 40 });
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const res = await fetchLiveYandexSnapshotForRoute(
      route,
      {
        current: { fromDt: '2026-12-01', toDt: '2026-12-10' },
        previous: { fromDt: '2026-11-21', toDt: '2026-11-30' },
      },
      { fetchImpl: mockFetchDiagFails, db: mockDb },
    );

    expect(res.trafficAvailable).toBe(true);
    expect(res.diagnosticsAvailable).toBe(false);
    expect(res.diagnosticsSync).toBeNull();
    expect(queriedOpsIssues).toBe(false);
  });

  it('guards reconnect_required status transitions with expectedCredentialVersion', async () => {
    const mockDbForVersion = (currentVersion: number) =>
      ({
        update: () => ({
          set: () => ({
            where: () => ({
              returning: async () => (currentVersion === 2 ? [{ id: 1 }] : []),
            }),
          }),
        }),
      }) as any;

    const staleAttempt = await markYandexConnectionReconnectRequired(
      1,
      'org_test',
      1,
      mockDbForVersion(1),
    );
    const currentAttempt = await markYandexConnectionReconnectRequired(
      1,
      'org_test',
      2,
      mockDbForVersion(2),
    );
    expect(staleAttempt).toBe(false);
    expect(currentAttempt).toBe(true);
  });
});
