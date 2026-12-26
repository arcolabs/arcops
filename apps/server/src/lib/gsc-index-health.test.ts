import { describe, expect, mock, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';

mock.module('@/db/client', () => ({ db: {} }));

const { runDailyGscIndexHealth, summarizeIndexSamples } = await import('./gsc-index-health');

describe('summarizeIndexSamples', () => {
  test('flags indexed_ratio < 50% and Discovered - currently not indexed > 30%', () => {
    const samples = [
      ...Array.from({ length: 4 }, () => ({
        verdict: 'PASS',
        coverageState: 'Submitted and indexed',
      })),
      ...Array.from({ length: 12 }, () => ({
        verdict: 'NEUTRAL',
        coverageState: 'Discovered - currently not indexed',
      })),
      ...Array.from({ length: 4 }, () => ({
        verdict: 'NEUTRAL',
        coverageState: 'Crawled - currently not indexed',
      })),
    ];

    const summary = summarizeIndexSamples(samples, '2026-12-25');
    expect(summary.sampledCount).toBe(20);
    expect(summary.indexedCount).toBe(4);
    expect(summary.indexedRatio).toBe(0.2);
    expect(summary.discoveredNotIndexedCount).toBe(12);
    expect(summary.discoveredNotIndexedRatio).toBe(0.6);
    expect(summary.crawledNotIndexedCount).toBe(4);
    expect(summary.alerts.map((a) => a.code).sort()).toEqual([
      'gsc_high_discovered_not_indexed',
      'gsc_low_indexed_ratio',
    ]);
  });

  test('excludes unknown samples (null verdict & coverageState) from ratio denominator and suppresses false 0% alerts', () => {
    const unknownSamples = Array.from({ length: 12 }, () => ({
      verdict: null,
      coverageState: null,
    }));
    const summary = summarizeIndexSamples(unknownSamples, '2026-12-25');
    expect(summary.sampledCount).toBe(12);
    expect(summary.knownCount).toBe(0);
    expect(summary.unknownCount).toBe(12);
    expect(summary.otherExcludedCount).toBe(0);
    expect(summary.indexedRatio).toBeNull();
    expect(summary.discoveredNotIndexedRatio).toBeNull();
    expect(summary.alerts).toHaveLength(0);
  });

  test('stays silent when indexed ratio is healthy', () => {
    const samples = [
      ...Array.from({ length: 18 }, () => ({
        verdict: 'PASS',
        coverageState: 'Submitted and indexed',
      })),
      ...Array.from({ length: 2 }, () => ({
        verdict: 'NEUTRAL',
        coverageState: 'Discovered - currently not indexed',
      })),
    ];
    const summary = summarizeIndexSamples(samples, '2026-12-25');
    expect(summary.indexedRatio).toBe(0.9);
    expect(summary.alerts).toHaveLength(0);
  });
});

describe('runDailyGscIndexHealth', () => {
  test('persists sitemap snapshots, samples stratified URLs, and alerts via sendOpsAlert with real siteDomain', async () => {
    const insertedTables: string[] = [];
    const alerts: Array<Record<string, unknown>> = [];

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
          then(resolve: (rows: any[]) => unknown) {
            if (table === 'gsc_site_links') {
              return Promise.resolve([{ id: 6, domain: 'partner.example.com' }]).then(resolve);
            }
            return Promise.resolve([]).then(resolve);
          },
        };
        return chain;
      },
      insert(t: Table) {
        insertedTables.push(getTableName(t));
        const chain: any = {
          values() {
            return chain;
          },
          onConflictDoUpdate() {
            return Promise.resolve([]);
          },
        };
        return chain;
      },
    };

    const sitemapUrls = Array.from(
      { length: 15 },
      (_, i) => `https://partner.example.com/en/models/m-${i}`,
    );
    const result = await runDailyGscIndexHealth({
      db: mockDb,
      now: new Date('2026-12-25T06:45:00Z'),
      sampleLimitPerSite: 12,
      delayMs: 0,
      getSitemapHealthFn: async () => ({
        rows: [
          {
            path: 'https://partner.example.com/sitemap.xml',
            type: 'sitemap',
            isPending: false,
            isSitemapsIndex: false,
            lastSubmitted: '2026-12-24T00:00:00.000Z',
            lastDownloaded: '2026-12-25T00:00:00.000Z',
            errors: 0,
            warnings: 0,
            submittedUrls: 1850,
            indexedUrls: 120,
          },
        ],
        totals: {
          sitemaps: 1,
          pending: 0,
          errors: 0,
          warnings: 0,
          submittedUrls: 1850,
          indexedUrls: 120,
        },
        checkedAt: '2026-12-25T06:45:00.000Z',
      }),
      getInspectionAccessFn: async () => ({
        accessToken: 'tok',
        siteUrl: 'sc-domain:partner.example.com',
      }),
      fetchSitemapUrlsFn: async () => sitemapUrls,
      inspectUrlFn: async ({ inspectionUrl }) => ({
        verdict: inspectionUrl.endsWith('-0') ? 'PASS' : 'NEUTRAL',
        coverageState: inspectionUrl.endsWith('-0')
          ? 'Submitted and indexed'
          : 'Discovered - currently not indexed',
        indexingState: 'INDEXING_ALLOWED',
        pageFetchState: 'SUCCESSFUL',
        lastCrawlTime: null,
        googleCanonical: null,
      }),
      sendOpsAlertFn: async (input) => {
        alerts.push(input as unknown as Record<string, unknown>);
        return true;
      },
    });

    expect(result.sitesChecked).toBe(1);
    expect(result.sitemapsSnapshotted).toBe(1);
    expect(result.urlsInspected).toBe(12);
    expect(result.alertsSent).toBe(2);
    expect(insertedTables.filter((t) => t === 'gsc_sitemap_snapshots')).toHaveLength(1);
    expect(insertedTables.filter((t) => t === 'gsc_index_samples')).toHaveLength(12);
    expect(alerts.map((a) => a.code).sort()).toEqual([
      'gsc_high_discovered_not_indexed',
      'gsc_low_indexed_ratio',
    ]);
    expect(alerts.every((a) => a.siteDomain === 'partner.example.com')).toBe(true);
  });

  test('aborts stale writes and suppresses alerts when property is unlinked and rebound with new bindingUid (even at bindingVersion=1)', async () => {
    let currentBindingUid = 'gsl_old_1';
    const insertedTables: string[] = [];
    const alerts: Array<Record<string, unknown>> = [];

    const mockDb: any = {
      select() {
        let table = '';
        let hasJoin = false;
        const chain: any = {
          from(t: Table) {
            table = getTableName(t);
            return chain;
          },
          innerJoin() {
            hasJoin = true;
            return chain;
          },
          where() {
            return chain;
          },
          limit() {
            return chain;
          },
          then(resolve: (rows: any[]) => unknown) {
            if (table === 'gsc_site_links' && hasJoin) {
              return Promise.resolve([
                {
                  id: 6,
                  domain: 'partner.example.com',
                  gscProperty: 'sc-domain:partner.example.com',
                  bindingUid: 'gsl_old_1',
                  bindingVersion: 1,
                },
              ]).then(resolve);
            }
            if (table === 'gsc_site_links') {
              return Promise.resolve([
                {
                  gscProperty: 'sc-domain:partner.example.com',
                  bindingUid: currentBindingUid,
                  bindingVersion: 1,
                  status: 'active',
                },
              ]).then(resolve);
            }
            return Promise.resolve([]).then(resolve);
          },
        };
        return chain;
      },
      insert(t: Table) {
        insertedTables.push(getTableName(t));
        const chain: any = {
          values: () => chain,
          onConflictDoUpdate: () => Promise.resolve([]),
        };
        return chain;
      },
    };

    const res = await runDailyGscIndexHealth({
      db: mockDb,
      now: new Date('2026-12-25T06:45:00Z'),
      sampleLimitPerSite: 12,
      delayMs: 0,
      getSitemapHealthFn: async () => {
        // Simulate unlink + re-bind of the exact same property (new bindingUid, bindingVersion resets to 1)
        currentBindingUid = 'gsl_new_2';
        return {
          rows: [
            {
              path: 'https://partner.example.com/sitemap.xml',
              type: 'sitemap',
              isPending: false,
              isSitemapsIndex: false,
              lastSubmitted: null,
              lastDownloaded: null,
              errors: 5,
              warnings: 0,
              submittedUrls: 100,
              indexedUrls: 10,
            },
          ],
          totals: {
            sitemaps: 1,
            pending: 0,
            errors: 5,
            warnings: 0,
            submittedUrls: 100,
            indexedUrls: 10,
          },
          checkedAt: '2026-12-25T06:45:00Z',
        };
      },
      getInspectionAccessFn: async () => ({
        accessToken: 'tok',
        siteUrl: 'sc-domain:partner.example.com',
      }),
      fetchSitemapUrlsFn: async () => ['https://partner.example.com/'],
      inspectUrlFn: async () => ({
        verdict: 'NEUTRAL',
        coverageState: 'Discovered - currently not indexed',
        indexingState: 'INDEXING_ALLOWED',
        pageFetchState: 'SUCCESSFUL',
        lastCrawlTime: null,
        googleCanonical: null,
      }),
      sendOpsAlertFn: async (input) => {
        alerts.push(input as unknown as Record<string, unknown>);
        return true;
      },
    });

    expect(res.sitemapsSnapshotted).toBe(0);
    expect(res.urlsInspected).toBe(0);
    expect(res.alertsSent).toBe(0);
    expect(insertedTables).toHaveLength(0);
    expect(alerts).toHaveLength(0);
  });
});
