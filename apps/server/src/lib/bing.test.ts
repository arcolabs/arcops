import type { LookupAddress, LookupOptions } from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import { describe, expect, it } from 'bun:test';

import {
  buildBingOAuthCookie,
  createBingOAuthState,
  hashBingOAuthState,
  readBingOAuthCookie,
} from './bing-oauth-state';

// `bing.ts` imports the runtime DB client. The assertions below use provider
// boundary helpers only, so give the client a parseable URL without opening a
// connection (the injected fetch path is fully local).
process.env.DATABASE_URL ||= 'postgres://127.0.0.1:5432/bing_unit_test';
const {
  bingQuotaAllows,
  bingSiteMatchesDomain,
  bingWindowCalendarBounds,
  getBingDoctor,
  normalizeBingCrawlIssues,
  normalizeBingCrawlRows,
  normalizeBingInventoryRows,
  normalizeBingTrafficRows,
  normalizeVerifiedBingSites,
  summarizeBingCrawlIssues,
  summarizeBingInventoryRows,
} = await import('./bing');
const {
  createPinnedLookup,
  fetchPinnedKeyFile,
  resolvePublicHost,
  validateIndexNowUrls,
  verifyIndexNowKey,
} = await import('./indexnow');

describe('Bing integration contract', () => {
  it('binds only the exact site host, never a parent or path', () => {
    expect(bingSiteMatchesDomain('https://example.com', 'example.com')).toBe(true);
    expect(bingSiteMatchesDomain('https://www.example.com', 'example.com')).toBe(false);
    expect(bingSiteMatchesDomain('https://example.com/blog', 'example.com')).toBe(false);
  });

  it('offers only verified Bing sites for binding', () => {
    expect(
      normalizeVerifiedBingSites([
        { Url: 'https://example.com', IsVerified: true },
        { Url: 'https://unverified.example.com', IsVerified: false },
        { Url: 'https://missing-status.example.com' },
      ]),
    ).toEqual([{ siteUrl: 'https://example.com', host: 'example.com' }]);
  });

  it('refuses an over-quota batch before provider submission', () => {
    expect(bingQuotaAllows(2, { dailyQuota: 5, monthlyQuota: 20 })).toBe(true);
    expect(bingQuotaAllows(6, { dailyQuota: 5, monthlyQuota: 20 })).toBe(false);
    expect(bingQuotaAllows(2, { dailyQuota: null, monthlyQuota: null })).toBe(true);
  });

  it('normalizes Bing traffic rows without leaking the provider envelope', () => {
    expect(
      normalizeBingTrafficRows({
        results: [
          {
            Date: '/Date(1722470400000)/',
            Clicks: '4',
            Impressions: 30,
            IndexedPages: 18,
            CrawledPages: 7,
            CrawlErrors: 1,
          },
          {
            Date: '2024-07-31T00:00:00Z',
            Clicks: 2,
            Impressions: '20',
            IndexedPages: 17,
            CrawledPages: 5,
            CrawlErrors: 0,
          },
          { Date: 'not-a-date', Clicks: 99 },
        ],
      }),
    ).toEqual([
      { date: '2024-07-31', clicks: 2, impressions: 20, ctr: 0.1 },
      { date: '2024-08-01', clicks: 4, impressions: 30, ctr: 4 / 30 },
    ]);
  });

  it('keeps crawl and index metrics on their provider contract', () => {
    expect(
      normalizeBingCrawlRows({
        d: [
          { Date: '/Date(1722470400000)/', InIndex: '18', CrawledPages: 7, CrawlErrors: 1 },
          { Date: 'not-a-date', InIndex: 99 },
        ],
      }),
    ).toEqual([{ date: '2024-08-01', indexedPages: 18, crawledPages: 7, crawlErrors: 1 }]);
  });

  it('normalizes Bing crawl issue bit flags and summarizes affected URLs', () => {
    const rows = normalizeBingCrawlIssues({
      d: [
        { Url: 'https://example.com/server-error', HttpCode: 500, InLinks: 12, Issues: 8 },
        { Url: 'https://example.com/blocked', HttpCode: 200, InLinks: 3, Issues: 80 },
        {
          Url: 'https://example.com/malware',
          HttpCode: 200,
          InLinks: 1,
          Issues: 'ContainsMalware',
        },
        { Url: '', HttpCode: 404, Issues: 4 },
      ],
    });

    expect(rows).toEqual([
      {
        url: 'https://example.com/malware',
        httpCode: 200,
        inLinks: 1,
        issues: ['contains_malware'],
      },
      {
        url: 'https://example.com/server-error',
        httpCode: 500,
        inLinks: 12,
        issues: ['server_error'],
      },
      {
        url: 'https://example.com/blocked',
        httpCode: 200,
        inLinks: 3,
        issues: ['important_url_blocked', 'blocked_by_robots'],
      },
    ]);
    expect(summarizeBingCrawlIssues(rows, 2)).toEqual({
      rows: rows.slice(0, 2),
      totalUrls: 3,
      categories: [
        { code: 'contains_malware', count: 1 },
        { code: 'server_error', count: 1 },
        { code: 'important_url_blocked', count: 1 },
        { code: 'blocked_by_robots', count: 1 },
      ],
      truncated: true,
    });
  });

  it('aggregates weekly query rows with impression-weighted position', () => {
    const rows = normalizeBingInventoryRows([
      { Date: '2024-08-01', Query: 'arcops', Clicks: 2, Impressions: 20, AvgImpressionPosition: 4 },
      { Date: '2024-08-08', Query: 'arcops', Clicks: 3, Impressions: 30, AvgImpressionPosition: 8 },
      {
        Date: '2024-08-08',
        Query: 'seo ops',
        Clicks: 1,
        Impressions: 40,
        AvgImpressionPosition: 12,
      },
    ]);
    expect(summarizeBingInventoryRows(rows)).toEqual([
      { dimension: 'arcops', clicks: 5, impressions: 50, ctr: 0.1, position: 6.4 },
      { dimension: 'seo ops', clicks: 1, impressions: 40, ctr: 0.025, position: 12 },
    ]);
  });

  it('fences IndexNow URLs to the configured host', () => {
    expect(
      validateIndexNowUrls(['https://example.com/a', 'https://example.com/b'], 'example.com'),
    ).toBe(true);
    expect(validateIndexNowUrls(['http://example.com/b'], 'example.com')).toBe(false);
    expect(validateIndexNowUrls(['https://other.example.com/a'], 'example.com')).toBe(false);
    expect(validateIndexNowUrls(['https://example.com:8443/a'], 'example.com')).toBe(false);
  });

  it('verifies the exact key file without following redirects', async () => {
    const key = 'a1b2c3d4';
    const fetchKeyFile = async () => ({ status: 200, body: key });
    const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
    await expect(
      verifyIndexNowKey({ siteDomain: 'example.com', key, lookup, fetchKeyFile }),
    ).resolves.toBe(`https://example.com/${key}.txt`);
    await expect(
      verifyIndexNowKey({
        siteDomain: 'example.com',
        key,
        keyLocation: 'https://example.com/other.txt',
        lookup,
        fetchKeyFile,
      }),
    ).rejects.toMatchObject({ code: 'indexnow_key_invalid' });
    await expect(
      verifyIndexNowKey({ siteDomain: 'example.com', key: 'not-hex!', lookup, fetchKeyFile }),
    ).rejects.toMatchObject({ code: 'indexnow_key_invalid' });
    await expect(
      verifyIndexNowKey({ siteDomain: '127.0.0.1', key, fetchKeyFile }),
    ).rejects.toMatchObject({ code: 'indexnow_key_invalid' });
    for (const address of ['::', '::ffff:127.0.0.1', '2001:db8::1', 'ff00::1']) {
      await expect(
        verifyIndexNowKey({
          siteDomain: 'example.com',
          key,
          lookup: async () => [{ address, family: 6 }],
          fetchKeyFile,
        }),
      ).rejects.toMatchObject({ code: 'indexnow_key_invalid' });
    }
  });

  it('prefers IPv4 over IPv6 in resolvePublicHost and verifyIndexNowKey', async () => {
    const key = 'a1b2c3d4';
    const ipv6First = async () => [
      { address: '2606:4700:3033::ac43:bd8f', family: 6 },
      { address: '104.21.16.1', family: 4 },
      { address: '104.21.16.2', family: 4 },
    ];
    await expect(resolvePublicHost('example.com', ipv6First)).resolves.toEqual({
      address: '104.21.16.1',
      family: 4,
    });
    await expect(
      resolvePublicHost('example.com', async () => [
        { address: '2606:4700:3033::ac43:bd8f', family: 6 },
      ]),
    ).resolves.toEqual({
      address: '2606:4700:3033::ac43:bd8f',
      family: 6,
    });
    await expect(
      resolvePublicHost('example.com', async () => [
        { address: '104.21.16.1', family: 4 },
        { address: '::1', family: 6 },
      ]),
    ).rejects.toMatchObject({ code: 'indexnow_key_invalid' });

    const seenAddresses: Array<{ address: string; family: number }> = [];
    await expect(
      verifyIndexNowKey({
        siteDomain: 'example.com',
        key,
        lookup: ipv6First,
        fetchKeyFile: async (_location, address) => {
          seenAddresses.push(address);
          return { status: 200, body: key };
        },
      }),
    ).resolves.toBe(`https://example.com/${key}.txt`);
    expect(seenAddresses).toEqual([{ address: '104.21.16.1', family: 4 }]);
  });

  it('handles all:true array and scalar callback shapes in createPinnedLookup', () => {
    const pinnedLookup = createPinnedLookup({ address: '93.184.216.34', family: 4 });

    let allResult: unknown;
    pinnedLookup('example.com', { all: true }, (err, address, family) => {
      expect(err).toBeNull();
      expect(family).toBeUndefined();
      allResult = address;
    });
    expect(allResult).toEqual([{ address: '93.184.216.34', family: 4 }]);
    expect(() => (allResult as LookupAddress[]).sort((a, b) => a.family - b.family)).not.toThrow();

    let scalarWithOpts: unknown;
    pinnedLookup('example.com', { all: false }, (err, address, family) => {
      expect(err).toBeNull();
      scalarWithOpts = [address, family];
    });
    expect(scalarWithOpts).toEqual(['93.184.216.34', 4]);

    let scalarWithoutOpts: unknown;
    pinnedLookup('example.com', (err, address, family) => {
      expect(err).toBeNull();
      scalarWithoutOpts = [address, family];
    });
    expect(scalarWithoutOpts).toEqual(['93.184.216.34', 4]);
  });

  it('passes { all: true } lookup array cleanly through fetchPinnedKeyFile under Bun', async () => {
    let connected = false;
    const server = net.createServer((socket) => {
      connected = true;
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;

    let observedLookupOptions: LookupOptions | undefined;
    let observedLookupResult: unknown;

    try {
      let caughtError: unknown;
      try {
        await fetchPinnedKeyFile(
          new URL('https://example.com/a1b2c3d4.txt'),
          { address: '127.0.0.1', family: 4 },
          (options, callback) => {
            const innerLookup = options.lookup;
            expect(typeof innerLookup).toBe('function');
            return https.request(
              {
                ...options,
                port,
                lookup: ((
                  hostname: string,
                  lookupOpts: LookupOptions,
                  cb: Parameters<NonNullable<typeof innerLookup>>[2],
                ) => {
                  observedLookupOptions = lookupOpts;
                  return innerLookup!(hostname, lookupOpts, (err, address, family) => {
                    observedLookupResult = Array.isArray(address)
                      ? address.map((entry) => ({ ...entry }))
                      : address;
                    cb(err, address, family);
                  });
                }) as typeof innerLookup,
              },
              callback,
            );
          },
        );
      } catch (error) {
        caughtError = error;
      }

      expect(connected).toBe(true);
      expect(observedLookupOptions).toMatchObject({ all: true });
      expect(observedLookupResult).toEqual([{ address: '127.0.0.1', family: 4 }]);
      expect(caughtError).toBeInstanceOf(Error);
      expect((caughtError as NodeJS.ErrnoException).code).not.toBe('ERR_INVALID_IP_ADDRESS');
    } finally {
      server.close();
    }
  });

  it('uses a single-use, hashed OAuth state cookie', () => {
    const state = createBingOAuthState();
    expect(state.length).toBeGreaterThan(20);
    expect(hashBingOAuthState(state)).not.toBe(state);
    const req = { headers: { host: 'arcops.cc', 'x-forwarded-proto': 'https' } };
    const cookie = buildBingOAuthCookie(state, req);
    expect(readBingOAuthCookie(cookie)).toBe(state);
    expect(buildBingOAuthCookie(null, req)).toContain('Max-Age=0');
  });

  it('derives exact calendar bounds matching filterBingRows across timezones', () => {
    // UTC
    expect(
      bingWindowCalendarBounds({
        fromDt: '2026-12-08T00:00:00.000Z',
        toDt: '2026-12-14T23:59:59.000Z',
      }),
    ).toEqual({ from: '2026-12-08', to: '2026-12-14' });
    // UTC-8 (tz=480)
    expect(
      bingWindowCalendarBounds({
        fromDt: '2026-12-08T08:00:00.000Z',
        toDt: '2026-12-15T07:59:59.000Z',
      }),
    ).toEqual({ from: '2026-12-08', to: '2026-12-14' });
    // UTC+8 (tz=-480)
    expect(
      bingWindowCalendarBounds({
        fromDt: '2026-12-07T16:00:00.000Z',
        toDt: '2026-12-14T15:59:59.000Z',
      }),
    ).toEqual({ from: '2026-12-08', to: '2026-12-14' });
    // Exact noon boundary
    expect(
      bingWindowCalendarBounds({
        fromDt: '2026-12-08T12:00:00.000Z',
        toDt: '2026-12-14T12:00:00.000Z',
      }),
    ).toEqual({ from: '2026-12-08', to: '2026-12-14' });
    // Invalid / inverted
    expect(
      bingWindowCalendarBounds({
        fromDt: '2026-12-15T00:00:00.000Z',
        toDt: '2026-12-14T00:00:00.000Z',
      }),
    ).toBeNull();
  });

  it('reports a disabled route instead of reading legacy bindings', async () => {
    const previous = process.env.BING_INTEGRATION_V2_ENABLED;
    delete process.env.BING_INTEGRATION_V2_ENABLED;
    try {
      await expect(getBingDoctor(42)).resolves.toMatchObject({
        provider: 'bing_webmaster',
        enabled: false,
        site_id: 42,
        effective_route: { status: 'unconfigured', source: 'none', configured: false },
        aggregate: 'blocked',
      });
    } finally {
      if (previous == null) delete process.env.BING_INTEGRATION_V2_ENABLED;
      else process.env.BING_INTEGRATION_V2_ENABLED = previous;
    }
  });
});
