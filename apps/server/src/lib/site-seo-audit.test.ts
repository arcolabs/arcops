import { EventEmitter } from 'node:events';
import type http from 'node:http';
import type https from 'node:https';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'bun:test';
import {
  evaluateAiCrawlersFromRobotsTxt,
  fetchWithUrlGuard,
  getSiteSeoAuditSnapshot,
  parseStoredSeoAuditSnapshot,
  probeBraveSearchCoverage,
  runLiveSiteSeoAudit,
  siteSeoAuditSnapshotSchema,
  upsertSiteSeoAuditSnapshot,
  type PinnedRequestFn,
  type SiteSeoAuditSnapshot,
} from './db/site-seo-audit';
import {
  SHAREABLE_ANALYTICS_SECTIONS,
  parseStoredShareLinks,
  recordPublicSiteShareLinkView,
  updateSiteShareLink,
  type ResolvedShareLink,
} from './db/site-share-links';
import { TenantError, type RawDb, type TenantScope } from './db/internal';
import { presentPublicSharedReport, publicSharedReportHead } from './public-shared-report';
import { loadPublicSharedReportFromServer } from './public-shared-report.server';
import { authorizeShareTokenRequest, requiredSectionForSharePath } from './share-link-auth';

function sampleSnapshot(): SiteSeoAuditSnapshot {
  return {
    fetchedAt: '2026-11-18T06:00:00.000Z',
    rankedKeywordsTotal: 142,
    referringDomains: 38,
    backlinks: 215,
    brokenBacklinks: 2,
    domainRank: 29,
    findings: [
      {
        id: 'missing-meta-description',
        severity: 'warning',
        title: 'Missing meta description on homepage',
        detail: 'Homepage HTML has no meta description tag.',
        metric: '0 chars',
        recommendation: 'Add a 110-155 character meta description.',
        pageUrl: 'https://pickamovie.tv/',
      },
      {
        id: 'broken-internal-links',
        severity: 'critical',
        title: 'Broken internal links detected',
        detail: '1 link returned HTTP 404.',
        metric: '1 broken',
        recommendation: 'Fix or 301 redirect the broken route.',
        pageUrl: 'https://pickamovie.tv/old-picks',
      },
    ],
    keywords: {
      ranked: [
        {
          keyword: 'what movie should i watch tonight',
          position: 7,
          volume: 14800,
          cpc: 0.42,
          url: 'https://pickamovie.tv/',
          title: 'PickaMovie - Find What Movie to Watch',
        },
      ],
      demandGaps: [
        {
          keyword: 'random movie generator',
          volume: 27100,
          cpc: 0.35,
          competition: 'MEDIUM',
          currentPage: null,
        },
      ],
    },
    technical: {
      url: 'https://pickamovie.tv/',
      httpStatus: 200,
      title: 'PickaMovie - Movie Picker',
      titleLength: 25,
      metaDescription: null,
      metaDescriptionLength: 0,
      h1s: ['Pick the right movie in seconds'],
      canonical: 'https://pickamovie.tv/',
      robotsMeta: 'index, follow',
      robotsTxtStatus: 200,
      sitemapStatus: 200,
      sitemapUrlCount: 24,
      sitemapSampleUrls: ['https://pickamovie.tv/', 'https://pickamovie.tv/genres/sci-fi'],
      brokenLinks: [{ url: 'https://pickamovie.tv/old-picks', status: 404 }],
    },
  };
}

function createFakeScope(opts: {
  orgSiteIds: number[];
  initialSocialBySite?: Record<number, Record<string, unknown>>;
}): { scope: TenantScope; socialBySite: Record<number, Record<string, unknown>> } {
  const socialBySite: Record<number, Record<string, unknown>> = {
    ...(opts.initialSocialBySite ?? {}),
  };
  const orgSet = new Set(opts.orgSiteIds);

  const extractSiteIdFromSql = (query: any): number | null => {
    const chunks: unknown[] = query?.queryChunks ?? [];
    for (const chunk of chunks) {
      if (typeof chunk === 'number' && Number.isInteger(chunk) && chunk > 0) {
        return chunk;
      }
      if (
        chunk &&
        typeof chunk === 'object' &&
        'value' in chunk &&
        typeof chunk.value === 'number'
      ) {
        return chunk.value;
      }
    }
    return opts.orgSiteIds[0] ?? null;
  };

  const makeTx = () => ({
    execute: async (query: unknown) => {
      const siteId = extractSiteIdFromSql(query);
      if (!siteId || !(siteId in socialBySite)) return [];
      return [{ social: socialBySite[siteId] }];
    },
    insert: () => ({
      values: (vals: { siteId: number; social: Record<string, unknown> }) => ({
        onConflictDoUpdate: async ({ set }: { set: { social: Record<string, unknown> } }) => {
          socialBySite[vals.siteId] = set.social;
        },
      }),
    }),
  });

  const dbLike = {
    select: () => ({
      from: () => ({
        where: async () => {
          const firstId = opts.orgSiteIds[0];
          if (firstId == null || !(firstId in socialBySite)) return [];
          return [{ social: socialBySite[firstId] }];
        },
      }),
    }),
    transaction: async (fn: (tx: any) => Promise<any>) => fn(makeTx()),
  };

  const scope: TenantScope = {
    orgId: 'org_test_1',
    self: {} as any,
    db: dbLike as unknown as RawDb,
    exec: async () => [],
    assertSiteInOrg: async (siteId: number) => {
      if (!orgSet.has(siteId)) {
        throw new TenantError(404, 'not_found', 'Site not found.');
      }
    },
    lockSiteInOrg: async (_tx: any, siteId: number) => {
      if (!orgSet.has(siteId)) {
        throw new TenantError(404, 'not_found', 'Site not found.');
      }
    },
  };

  return { scope, socialBySite };
}

describe('site SEO audit data model & persistence', () => {
  it('validates and parses snapshots via Zod and rejects malformed payloads', () => {
    const valid = sampleSnapshot();
    expect(siteSeoAuditSnapshotSchema.parse(valid)).toEqual(valid);

    const parsedFromSocial = parseStoredSeoAuditSnapshot({
      twitter: 'https://x.com/pickamovie',
      _arcops_seo_audit: valid,
    });
    expect(parsedFromSocial.snapshot).toEqual(valid);

    const invalid = parseStoredSeoAuditSnapshot({
      _arcops_seo_audit: { fetchedAt: '', rankedKeywordsTotal: -5 },
    });
    expect(invalid.snapshot).toBeNull();
  });

  it('stores and reads _arcops_seo_audit via TenantScope while preserving sibling social keys', async () => {
    const { scope, socialBySite } = createFakeScope({
      orgSiteIds: [11],
      initialSocialBySite: {
        11: {
          twitter: 'https://x.com/plumyra',
          _arcops_social: { posts: [] },
          _arcops_share_links: [{ uid: 'sl_1', token: 's_b_abc', sections: ['audit'] }],
        },
      },
    });

    const snapshot = sampleSnapshot();
    const saved = await upsertSiteSeoAuditSnapshot(scope, 11, snapshot);
    expect(saved).toEqual(snapshot);

    // Sibling keys remain intact
    expect(socialBySite[11]?.twitter).toBe('https://x.com/plumyra');
    expect(socialBySite[11]?._arcops_social).toEqual({ posts: [] });
    expect(socialBySite[11]?._arcops_share_links).toHaveLength(1);

    const fetched = await getSiteSeoAuditSnapshot(scope, 11);
    expect(fetched).toEqual(snapshot);

    // Cross-org site fails closed with 404
    await expect(getSiteSeoAuditSnapshot(scope, 999)).rejects.toMatchObject({
      httpStatus: 404,
      code: 'not_found',
    });

    // Invalid snapshot fails validation with 422
    await expect(
      upsertSiteSeoAuditSnapshot(scope, 11, { ...snapshot, backlinks: -1 }),
    ).rejects.toMatchObject({
      httpStatus: 422,
      code: 'seo_audit_snapshot_invalid',
    });
  });
});

describe('runLiveSiteSeoAudit', () => {
  it('inspects HTML, robots.txt, sitemapindex/urlset, and broken internal links without DataForSEO', async () => {
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const fetchMock: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';

      if (url === 'https://plumyra.com/') {
        return new Response(
          `<!doctype html><html><head>
            <title>Plumyra - AI Visual Workspace</title>
            <meta name="description" content="Create, organize, and ship visual brand kits in minutes with Plumyra." />
            <meta name="robots" content="index, follow" />
            <link rel="canonical" href="https://plumyra.com/" />
          </head><body>
            <h1>Ship brand kits faster</h1>
            <a href="/pricing">Pricing</a>
            <a href="/missing-page">Old Docs</a>
          </body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      }
      if (url === 'https://plumyra.com/robots.txt') {
        return new Response(
          'User-agent: *\nAllow: /\nSitemap: https://plumyra.com/sitemap-index.xml\n',
          {
            status: 200,
          },
        );
      }
      if (url === 'https://plumyra.com/sitemap-index.xml') {
        return new Response(
          `<sitemapindex><sitemap><loc>https://plumyra.com/sitemap-pages.xml</loc></sitemap></sitemapindex>`,
          { status: 200 },
        );
      }
      if (url === 'https://plumyra.com/sitemap-pages.xml') {
        return new Response(
          `<urlset>
            <url><loc>https://plumyra.com/</loc></url>
            <url><loc>https://plumyra.com/pricing</loc></url>
          </urlset>`,
          { status: 200 },
        );
      }
      if (url === 'https://plumyra.com/pricing' && method === 'HEAD') {
        return new Response(null, { status: 200 });
      }
      if (url === 'https://plumyra.com/missing-page' && method === 'HEAD') {
        return new Response(null, { status: 404 });
      }
      return new Response('Not found', { status: 404 });
    }) as typeof fetch;

    const snapshot = await runLiveSiteSeoAudit({
      domain: 'plumyra.com',
      fetchImpl: fetchMock,
      lookup: publicLookup,
      dataForSeoConfig: {
        enabled: false,
        login: null,
        password: null,
        runCostLimitUsd: 2,
        dayCostLimitUsd: 5,
      },
    });

    expect(snapshot.technical.httpStatus).toBe(200);
    expect(snapshot.technical.title).toBe('Plumyra - AI Visual Workspace');
    expect(snapshot.technical.metaDescription).toBe(
      'Create, organize, and ship visual brand kits in minutes with Plumyra.',
    );
    expect(snapshot.technical.h1s).toEqual(['Ship brand kits faster']);
    expect(snapshot.technical.canonical).toBe('https://plumyra.com/');
    expect(snapshot.technical.robotsMeta).toBe('index, follow');
    expect(snapshot.technical.robotsTxtStatus).toBe(200);
    expect(snapshot.technical.sitemapStatus).toBe(200);
    expect(snapshot.technical.sitemapUrlCount).toBe(2);
    expect(snapshot.technical.sitemapSampleUrls).toEqual([
      'https://plumyra.com/',
      'https://plumyra.com/pricing',
    ]);
    expect(snapshot.technical.brokenLinks).toEqual([
      { url: 'https://plumyra.com/missing-page', status: 404 },
    ]);
    expect(snapshot.rankedKeywordsTotal).toBe(0);
    expect(snapshot.findings.some((f) => f.id === 'broken-internal-links')).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain('—');
  });

  it('enriches authority, ranked keywords, and demand gaps when DataForSEO is configured', async () => {
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const fetchMock: typeof fetch = (async (input: RequestInfo | URL) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://tierpik.com/') {
        return new Response(
          '<html><head><title>Tierpik</title></head><body><h1>Rank anything</h1></body></html>',
          {
            status: 200,
          },
        );
      }
      if (url === 'https://tierpik.com/robots.txt') return new Response('', { status: 404 });
      if (url === 'https://tierpik.com/sitemap.xml') return new Response('', { status: 404 });
      if (url.includes('/v3/backlinks/summary/live')) {
        return new Response(
          JSON.stringify({
            status_code: 20000,
            tasks: [
              {
                status_code: 20000,
                cost: 0.02,
                result: [{ referring_domains: 19, backlinks: 84, broken_backlinks: 3, rank: 22 }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/v3/dataforseo_labs/google/ranked_keywords/live')) {
        return new Response(
          JSON.stringify({
            status_code: 20000,
            tasks: [
              {
                status_code: 20000,
                result: [
                  {
                    total_count: 15,
                    items: [
                      {
                        keyword_data: {
                          keyword: 'tier list maker online',
                          keyword_info: { search_volume: 12100, cpc: 0.65 },
                        },
                        ranked_serp_element: {
                          serp_item: {
                            rank_absolute: 4,
                            url: 'https://tierpik.com/',
                            title: 'Tierpik Tier List Maker',
                          },
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/v3/dataforseo_labs/google/keyword_ideas/live')) {
        return new Response(
          JSON.stringify({
            status_code: 20000,
            tasks: [
              {
                status_code: 20000,
                cost: 0.01,
                result: [
                  {
                    items: [
                      {
                        keyword_data: {
                          keyword: 'anime tier list template',
                          keyword_info: { search_volume: 9900, cpc: 0.25, competition: 0.45 },
                        },
                      },
                    ],
                  },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/v3/dataforseo_labs/google/keyword_overview/live')) {
        return new Response(
          JSON.stringify({
            status_code: 20000,
            tasks: [{ status_code: 20000, cost: 0.01, result: [{ items: [] }] }],
          }),
          { status: 200 },
        );
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const snapshot = await runLiveSiteSeoAudit({
      domain: 'tierpik.com',
      demandKeywords: ['tier list maker'],
      fetchImpl: fetchMock,
      lookup: publicLookup,
      dataForSeoConfig: {
        enabled: true,
        login: 'dfs-login',
        password: 'dfs-password',
        gateway: 'direct',
        runCostLimitUsd: 2,
        dayCostLimitUsd: 5,
      },
    });

    expect(snapshot.referringDomains).toBe(19);
    expect(snapshot.backlinks).toBe(84);
    expect(snapshot.brokenBacklinks).toBe(3);
    expect(snapshot.domainRank).toBe(22);
    expect(snapshot.rankedKeywordsTotal).toBe(15);
    expect(snapshot.keywords.ranked).toHaveLength(1);
    expect(snapshot.keywords.ranked[0]?.keyword).toBe('tier list maker online');
    expect(snapshot.keywords.demandGaps).toEqual([
      {
        keyword: 'anime tier list template',
        volume: 9900,
        cpc: 0.25,
        competition: 'MEDIUM',
        currentPage: null,
      },
    ]);
    expect(snapshot.findings.some((f) => f.id === 'broken-backlinks')).toBe(true);
    expect(snapshot.findings.some((f) => f.id === 'keyword-demand-gaps')).toBe(true);
  });

  it('fetches ranked keywords through Monid when DATAFORSEO_GATEWAY=monid', async () => {
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const monidEndpoints: string[] = [];
    const fetchMock: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://pickamovie.tv/') {
        return new Response(
          '<html><head><title>PickaMovie</title></head><body><h1>Pick a movie</h1></body></html>',
          { status: 200 },
        );
      }
      if (url === 'https://pickamovie.tv/robots.txt') return new Response('', { status: 200 });
      if (url === 'https://pickamovie.tv/sitemap.xml') {
        return new Response('<urlset><url><loc>https://pickamovie.tv/</loc></url></urlset>', {
          status: 200,
        });
      }
      if (url === 'https://api.monid.ai/v1/run') {
        const payload = JSON.parse(String(init?.body ?? '{}')) as {
          provider?: string;
          endpoint?: string;
          input?: Record<string, unknown>;
        };
        monidEndpoints.push(`${payload.provider}:${payload.endpoint}`);
        if (payload.provider === 'dataforseo' && payload.endpoint === '/backlinks/summary') {
          return new Response(
            JSON.stringify({
              runId: 'run_bl',
              status: 'COMPLETED',
              output: [{ referring_domains: 4, backlinks: 7, broken_backlinks: 0, rank: 51 }],
              cost: { value: 0.02, currency: 'USD' },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (payload.provider === 'ahrefs' && payload.endpoint === '/site-explorer/domain-rating') {
          return new Response(
            JSON.stringify({
              runId: 'run_dr',
              status: 'COMPLETED',
              output: { domain_rating: 51, ahrefs_rank: 1000 },
              cost: { value: 0.00129, currency: 'USD' },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (payload.provider === 'dataforseo' && payload.endpoint === '/labs/ranked-keywords') {
          return new Response(
            JSON.stringify({
              runId: 'run_kw',
              status: 'COMPLETED',
              output: [
                {
                  total_count: 1699,
                  items: [
                    {
                      keyword_data: {
                        keyword: 'annie 2014 full movie english',
                        keyword_info: { search_volume: 40, cpc: 0 },
                      },
                      ranked_serp_element: {
                        serp_item: {
                          rank_absolute: 1,
                          url: 'https://pickamovie.tv/title/annie-2014',
                          title: 'Annie (2014)',
                        },
                      },
                    },
                  ],
                },
              ],
              cost: { value: 0.012, currency: 'USD' },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const snapshot = await runLiveSiteSeoAudit({
      domain: 'pickamovie.tv',
      fetchImpl: fetchMock,
      lookup: publicLookup,
      dataForSeoConfig: {
        enabled: true,
        login: null,
        password: null,
        gateway: 'monid',
        monidApiKey: 'monid_test_key',
        runCostLimitUsd: 2,
        dayCostLimitUsd: 5,
      },
    });

    expect(monidEndpoints).toContain('dataforseo:/labs/ranked-keywords');
    expect(snapshot.rankedKeywordsTotal).toBe(1699);
    expect(snapshot.keywords.ranked).toEqual([
      {
        keyword: 'annie 2014 full movie english',
        position: 1,
        volume: 40,
        cpc: 0,
        url: 'https://pickamovie.tv/title/annie-2014',
        title: 'Annie (2014)',
      },
    ]);
  });

  it('does not fall through to direct DataForSEO or accept failed task output when DATAFORSEO_GATEWAY=monid', async () => {
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    let directCalled = false;
    const fetchMock: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('api.dataforseo.com')) {
        directCalled = true;
        return new Response('', { status: 500 });
      }
      if (url === 'https://plumyra.com/') {
        return new Response(
          '<html><head><title>Plumyra</title></head><body><h1>Account audit</h1></body></html>',
          { status: 200 },
        );
      }
      if (url === 'https://plumyra.com/robots.txt') return new Response('', { status: 200 });
      if (url === 'https://plumyra.com/sitemap.xml') {
        return new Response('<urlset><url><loc>https://plumyra.com/</loc></url></urlset>', {
          status: 200,
        });
      }
      if (url === 'https://api.monid.ai/v1/run') {
        const payload = JSON.parse(String(init?.body ?? '{}')) as {
          provider?: string;
          endpoint?: string;
        };
        if (payload.provider === 'dataforseo' && payload.endpoint === '/labs/ranked-keywords') {
          return new Response(
            JSON.stringify({
              runId: 'run_kw_task_err',
              status: 'COMPLETED',
              output: [{ status_code: 40501, status_message: 'Invalid Field' }],
              cost: { value: 0, currency: 'USD' },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            runId: 'run_other',
            status: 'COMPLETED',
            output: [{ referring_domains: 2, backlinks: 3, broken_backlinks: 0, rank: 0 }],
            cost: { value: 0.01, currency: 'USD' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const snapshot = await runLiveSiteSeoAudit({
      domain: 'plumyra.com',
      fetchImpl: fetchMock,
      lookup: publicLookup,
      dataForSeoConfig: {
        enabled: true,
        login: 'dfs-login',
        password: 'dfs-password',
        gateway: 'monid',
        monidApiKey: 'monid_test_key',
        runCostLimitUsd: 2,
        dayCostLimitUsd: 5,
      },
    });

    expect(directCalled).toBe(false);
    expect(snapshot.rankedKeywordsTotal).toBe(0);
    expect(snapshot.keywords.ranked).toEqual([]);
  });

  it('blocks internal SSRF addresses during live audit', async () => {
    await expect(
      runLiveSiteSeoAudit({
        domain: 'http://127.0.0.1:8080',
        fetchImpl: (async () => new Response('nope')) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({
      httpStatus: 422,
      code: 'seo_audit_url_blocked',
    });
  });
});

describe('share-link auth & view telemetry for audit section', () => {
  const makeResolved = (sections: ResolvedShareLink['link']['sections']): ResolvedShareLink => ({
    siteId: 10,
    orgId: 'org_manoj',
    siteName: 'PickaMovie',
    siteDomain: 'pickamovie.tv',
    siteLogoUrl: null,
    hasGsc: false,
    hasStripe: false,
    lastEventAt: null,
    sites: [
      {
        id: 10,
        name: 'PickaMovie',
        domain: 'pickamovie.tv',
        logoUrl: null,
        hasGsc: false,
        hasStripe: false,
        lastEventAt: null,
      },
      {
        id: 11,
        name: 'Plumyra',
        domain: 'plumyra.com',
        logoUrl: null,
        hasGsc: false,
        hasStripe: false,
        lastEventAt: null,
      },
    ],
    link: {
      uid: 'sl_audit',
      token: 's_a_0123456789abcdefghijKLMN',
      label: 'SEO Audit',
      sections,
      siteIds: [10, 11],
      maskEmails: true,
      defaultRange: '30d',
      createdAt: '2026-11-18T00:00:00.000Z',
      updatedAt: '2026-11-18T00:00:00.000Z',
      viewCount: 2,
      lastViewedAt: '2026-11-18T01:00:00.000Z',
    },
  });

  it('includes audit in SHAREABLE_ANALYTICS_SECTIONS and maps /api/sites/:id/seo-audit', () => {
    expect(SHAREABLE_ANALYTICS_SECTIONS).toContain('audit');
    expect(requiredSectionForSharePath('/api/sites/10/seo-audit')).toBe('audit');
  });

  it('allows GET /api/sites/:id/seo-audit for audit tokens and blocks POST or missing section', async () => {
    const token = 's_a_0123456789abcdefghijKLMN';
    const okGet = await authorizeShareTokenRequest(
      {
        method: 'GET',
        url: '/api/sites/11/seo-audit',
        headers: { 'x-arcops-share-token': token },
      },
      11,
      { resolve: async () => makeResolved(['audit', 'authority']) },
    );
    expect(okGet.ok).toBe(true);

    const forbiddenSection = await authorizeShareTokenRequest(
      {
        method: 'GET',
        url: '/api/sites/10/seo-audit',
        headers: { 'x-arcops-share-token': token },
      },
      10,
      { resolve: async () => makeResolved(['traffic']) },
    );
    expect(forbiddenSection).toMatchObject({
      ok: false,
      httpStatus: 403,
      code: 'share_link_section_forbidden',
    });

    const forbiddenPost = await authorizeShareTokenRequest(
      {
        method: 'POST',
        url: '/api/sites/10/seo-audit',
        headers: { 'x-arcops-share-token': token },
      },
      10,
      { resolve: async () => makeResolved(['audit']) },
    );
    expect(forbiddenPost).toMatchObject({
      ok: false,
      httpStatus: 403,
      code: 'share_link_read_only',
    });

    const wrongSite = await authorizeShareTokenRequest(
      {
        method: 'GET',
        url: '/api/sites/99/seo-audit',
        headers: { 'x-arcops-share-token': token },
      },
      99,
      { resolve: async () => makeResolved(['audit']) },
    );
    expect(wrongSite).toMatchObject({
      ok: false,
      httpStatus: 404,
      code: 'site_not_found',
    });
  });

  it('parses and preserves viewCount and lastViewedAt on share links', async () => {
    const token = 's_a_0123456789abcdefghijKLMN';
    const { links } = parseStoredShareLinks({
      _arcops_share_links: [
        {
          uid: 'sl_1',
          token,
          label: 'Audit',
          sections: ['audit'],
          maskEmails: true,
          defaultRange: '30d',
          createdAt: '2026-11-18T00:00:00.000Z',
          updatedAt: '2026-11-18T00:00:00.000Z',
          viewCount: 7,
          lastViewedAt: '2026-11-18T02:00:00.000Z',
        },
        {
          uid: 'sl_bad_telemetry',
          token: 's_a_abcdefghijklmnopqrstuvwxyz',
          label: 'Legacy',
          sections: ['traffic'],
          viewCount: -3,
          lastViewedAt: 123,
        },
      ],
    });
    expect(links[0]?.viewCount).toBe(7);
    expect(links[0]?.lastViewedAt).toBe('2026-11-18T02:00:00.000Z');
    expect(links[1]?.viewCount).toBeUndefined();
    expect(links[1]?.lastViewedAt).toBeUndefined();

    const { scope } = createFakeScope({
      orgSiteIds: [10],
      initialSocialBySite: {
        10: {
          _arcops_share_links: [links[0]],
        },
      },
    });
    const updated = await updateSiteShareLink(scope, 10, {
      uid: 'sl_1',
      label: 'Updated Audit',
      sections: ['audit', 'authority'],
    });
    expect(updated.link.viewCount).toBe(7);
    expect(updated.link.lastViewedAt).toBe('2026-11-18T02:00:00.000Z');
  });

  it('recordPublicSiteShareLinkView increments viewCount, sets lastViewedAt, and swallows DB errors', async () => {
    const token = 's_a_0123456789abcdefghijKLMN'; // siteId = 10 (base36 'a')
    let storedSocial: Record<string, unknown> = {
      _arcops_seo_audit: sampleSnapshot(),
      _arcops_share_links: [
        {
          uid: 'sl_1',
          token,
          label: 'Audit',
          sections: ['audit'],
          maskEmails: true,
          defaultRange: '30d',
          createdAt: '2026-11-18T00:00:00.000Z',
          updatedAt: '2026-11-18T00:00:00.000Z',
        },
      ],
    };

    const fakeDb = {
      transaction: async (fn: (tx: any) => Promise<void>) => {
        let execCalls = 0;
        const tx = {
          execute: async () => {
            execCalls += 1;
            if (execCalls === 1) return [{ id: 10 }];
            return [{ social: storedSocial }];
          },
          update: () => ({
            set: (vals: { social: Record<string, unknown> }) => ({
              where: async () => {
                storedSocial = vals.social;
              },
            }),
          }),
        };
        await fn(tx);
      },
    } as unknown as RawDb;

    await recordPublicSiteShareLinkView(fakeDb, token);
    const afterFirst = parseStoredShareLinks(storedSocial).links[0]!;
    expect(afterFirst.viewCount).toBe(1);
    expect(typeof afterFirst.lastViewedAt).toBe('string');
    expect(storedSocial._arcops_seo_audit).toBeDefined();

    await recordPublicSiteShareLinkView(fakeDb, token);
    const afterSecond = parseStoredShareLinks(storedSocial).links[0]!;
    expect(afterSecond.viewCount).toBe(2);

    // DB errors are swallowed cleanly
    const throwingDb = {
      transaction: async () => {
        throw new Error('connection refused');
      },
    } as unknown as RawDb;
    await expect(recordPublicSiteShareLinkView(throwingDb, token)).resolves.toBeUndefined();
  });

  it('presentPublicSharedReport, loadPublicSharedReportFromServer, and publicSharedReportHead handle multi-site SEO reports without em-dashes', async () => {
    const resolved = makeResolved(['audit', 'authority']);
    resolved.sites!.push({
      id: 12,
      name: 'Tierpik',
      domain: 'tierpik.com',
      logoUrl: null,
      hasGsc: false,
      hasStripe: false,
      lastEventAt: null,
    });

    const presented = presentPublicSharedReport(resolved);
    expect(presented?.share_link.view_count).toBe(2);
    expect(presented?.share_link.last_viewed_at).toBe('2026-11-18T01:00:00.000Z');
    expect(presented?.share_link.sections).toContain('audit' as any);

    const tracked: string[] = [];
    const loaded = await loadPublicSharedReportFromServer(
      '  s_a_0123456789abcdefghijKLMN  ',
      async () => resolved,
      async (tok) => {
        tracked.push(tok);
        throw new Error('best effort fail');
      },
    );
    expect(loaded).not.toBeNull();
    expect(tracked).toEqual(['s_a_0123456789abcdefghijKLMN']);

    const missing = await loadPublicSharedReportFromServer(
      's_a_missingtoken1234567890',
      async () => null,
      async (tok) => {
        tracked.push(tok);
      },
    );
    expect(missing).toBeNull();
    expect(tracked).toHaveLength(1);

    const head = publicSharedReportHead(loaded);
    const titleMeta = head.meta.find((m) => 'title' in m) as { title: string };
    const descMeta = head.meta.find((m) => 'name' in m && m.name === 'description') as {
      content: string;
    };
    expect(titleMeta.title).toBe(
      'PickaMovie, Plumyra & Tierpik - Multi-Product SEO & Authority Report | Arcops',
    );
    expect(descMeta.content).toContain('PickaMovie, Plumyra & Tierpik');
    expect(descMeta.content).toContain('3 products');
    expect(JSON.stringify(head)).not.toContain('—');
  });
});

describe('fetchWithUrlGuard SSRF pinning & bounded streaming', () => {
  it('pins validated IPv4 lookup, Host header, and TLS servername across redirects and blocks internal redirect targets', async () => {
    const observedOptions: https.RequestOptions[] = [];
    const lookupCalls: string[] = [];

    const requestImpl: PinnedRequestFn = (_isHttps, options, callback) => {
      observedOptions.push(options);
      const req = new EventEmitter() as http.ClientRequest & {
        destroyed: boolean;
        destroy: (err?: Error) => any;
        end: () => any;
      };
      req.destroyed = false;
      req.destroy = () => {
        req.destroyed = true;
        req.emit('close');
        return req;
      };
      req.end = () => {
        queueMicrotask(() => {
          const res = new PassThrough() as unknown as http.IncomingMessage;
          if (observedOptions.length === 1) {
            res.statusCode = 302;
            res.headers = { location: 'https://www.rebind-test.example/home' };
          } else {
            res.statusCode = 200;
            res.headers = { 'content-type': 'text/html' };
          }
          callback(res);
          if (observedOptions.length === 2) {
            res.push('<html><title>Pinned OK</title></html>');
            res.push(null);
          }
        });
        return req;
      };
      return req;
    };

    const result = await fetchWithUrlGuard({
      url: 'https://rebind-test.example/',
      method: 'GET',
      timeoutMs: 4_000,
      maxBodyChars: 1024,
      accept: 'text/html',
      requestImpl,
      lookup: async (host) => {
        lookupCalls.push(host);
        if (host === 'rebind-test.example') {
          return [
            { address: '2606:4700:4700::1111', family: 6 },
            { address: '93.184.216.34', family: 4 },
          ];
        }
        return [{ address: '93.184.216.35', family: 4 }];
      },
    });

    expect(result.ok).toBe(true);
    expect(result.finalUrl).toBe('https://www.rebind-test.example/home');
    expect(result.body).toBe('<html><title>Pinned OK</title></html>');
    expect(lookupCalls).toEqual(['rebind-test.example', 'www.rebind-test.example']);
    expect(observedOptions).toHaveLength(2);

    // Hop 1 pinned to IPv4 93.184.216.34 with Host and SNI servername preserved
    const hop1 = observedOptions[0]!;
    expect((hop1.headers as Record<string, string>)?.host).toBe('rebind-test.example');
    expect(hop1.servername).toBe('rebind-test.example');
    expect(typeof hop1.lookup).toBe('function');
    await new Promise<void>((resolve) => {
      (hop1.lookup as any)('rebind-test.example', { all: true }, (_e: any, addrs: any) => {
        expect(addrs).toEqual([{ address: '93.184.216.34', family: 4 }]);
        resolve();
      });
    });

    // Redirect to an internal IP or hostname resolving internally is blocked before connecting
    let secondHopConnected = false;
    const blockedRedirectReq: PinnedRequestFn = (_isHttps, _options, callback) => {
      const req = new EventEmitter() as http.ClientRequest & {
        destroyed: boolean;
        destroy: () => any;
        end: () => any;
      };
      req.destroyed = false;
      req.destroy = () => {
        req.destroyed = true;
        req.emit('close');
        return req;
      };
      req.end = () => {
        queueMicrotask(() => {
          if (secondHopConnected) {
            throw new Error('Should not connect to internal redirect target');
          }
          secondHopConnected = true;
          const res = new PassThrough() as unknown as http.IncomingMessage;
          res.statusCode = 302;
          res.headers = { location: 'http://169.254.169.254/latest/meta-data/' };
          callback(res);
        });
        return req;
      };
      return req;
    };

    const blocked = await fetchWithUrlGuard({
      url: 'https://public-redirect.example/',
      method: 'GET',
      timeoutMs: 4_000,
      maxBodyChars: 1024,
      accept: 'text/html',
      requestImpl: blockedRedirectReq,
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.blockedReason).toBe('url_points_to_internal_network');
  });

  it('bounds response body reads on both Node streams and Fetch ReadableStreams without buffering full payloads', async () => {
    let emittedChunks = 0;
    let nodeReqDestroyed = false;

    const streamingReq: PinnedRequestFn = (_isHttps, _options, callback) => {
      const req = new EventEmitter() as http.ClientRequest & {
        destroyed: boolean;
        destroy: () => any;
        end: () => any;
      };
      req.destroyed = false;
      req.destroy = () => {
        nodeReqDestroyed = true;
        req.destroyed = true;
        req.emit('close');
        return req;
      };
      req.end = () => {
        queueMicrotask(() => {
          const res = new PassThrough() as unknown as http.IncomingMessage;
          res.statusCode = 200;
          res.headers = { 'content-type': 'text/html' };
          callback(res);
          for (let i = 0; i < 20; i += 1) {
            if (nodeReqDestroyed) break;
            emittedChunks += 1;
            res.push('A'.repeat(100));
          }
          res.push(null);
        });
        return req;
      };
      return req;
    };

    const nodeResult = await fetchWithUrlGuard({
      url: 'https://large-node.example/',
      method: 'GET',
      timeoutMs: 4_000,
      maxBodyChars: 250,
      accept: 'text/html',
      requestImpl: streamingReq,
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    expect(nodeResult.ok).toBe(true);
    expect(nodeResult.body.length).toBe(250);
    expect(nodeReqDestroyed).toBe(true);
    expect(emittedChunks).toBeLessThanOrEqual(4);

    let pulledChunks = 0;
    let streamCancelled = false;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks += 1;
        if (pulledChunks > 100) {
          controller.close();
          return;
        }
        controller.enqueue(new TextEncoder().encode('B'.repeat(100)));
      },
      cancel() {
        streamCancelled = true;
      },
    });

    const fetchResult = await fetchWithUrlGuard({
      url: 'https://large-fetch.example/',
      method: 'GET',
      timeoutMs: 4_000,
      maxBodyChars: 250,
      accept: 'text/html',
      lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: (async () =>
        new Response(hugeStream, {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })) as unknown as typeof fetch,
    });
    expect(fetchResult.ok).toBe(true);
    expect(fetchResult.body.length).toBe(250);
    expect(streamCancelled).toBe(true);
    expect(pulledChunks).toBeLessThan(10);
  });

  it('counts all child sitemaps within the bound and refuses to misreport partial totals when truncated or failing', async () => {
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const makeFetch = (childCount: number, failIdx?: number): typeof fetch =>
      (async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === 'https://multi-map.example/') {
          return new Response('<html><title>MultiMap</title><h1>Hi</h1></html>', { status: 200 });
        }
        if (url === 'https://multi-map.example/robots.txt') {
          return new Response('User-agent: *\nAllow: /\n', { status: 200 });
        }
        if (url === 'https://multi-map.example/sitemap.xml') {
          const entries = Array.from(
            { length: childCount },
            (_, idx) => `<sitemap><loc>https://multi-map.example/s-${idx}.xml</loc></sitemap>`,
          ).join('');
          return new Response(`<sitemapindex>${entries}</sitemapindex>`, { status: 200 });
        }
        const match = /\/s-(\d+)\.xml$/.exec(url);
        if (match) {
          const idx = Number(match[1]);
          if (failIdx === idx) return new Response('Server error', { status: 500 });
          return new Response(
            `<urlset><url><loc>https://multi-map.example/p-${idx}-a</loc></url><url><loc>https://multi-map.example/p-${idx}-b</loc></url></urlset>`,
            { status: 200 },
          );
        }
        return new Response('Not found', { status: 404 });
      }) as typeof fetch;

    const disabledDfs = {
      enabled: false,
      login: null,
      password: null,
      runCostLimitUsd: 2,
      dayCostLimitUsd: 5,
    };

    const exact = await runLiveSiteSeoAudit({
      domain: 'multi-map.example',
      fetchImpl: makeFetch(4),
      lookup: publicLookup,
      dataForSeoConfig: disabledDfs,
    });
    expect(exact.technical.sitemapUrlCount).toBe(8);
    expect(exact.technical.sitemapSampleUrls).toHaveLength(8);

    const partialFailed = await runLiveSiteSeoAudit({
      domain: 'multi-map.example',
      fetchImpl: makeFetch(4, 2),
      lookup: publicLookup,
      dataForSeoConfig: disabledDfs,
    });
    expect(partialFailed.technical.sitemapUrlCount).toBeNull();
    expect(partialFailed.technical.sitemapSampleUrls.length).toBeGreaterThan(0);
    expect(
      partialFailed.findings.find((f) => f.id === 'organic-footprint-expansion')?.metric,
    ).toBeUndefined();

    const overBound = await runLiveSiteSeoAudit({
      domain: 'multi-map.example',
      fetchImpl: makeFetch(26),
      lookup: publicLookup,
      dataForSeoConfig: disabledDfs,
    });
    expect(overBound.technical.sitemapUrlCount).toBeNull();
    expect(overBound.technical.sitemapSampleUrls).toHaveLength(10);
    expect(
      overBound.findings.find((f) => f.id === 'organic-footprint-expansion')?.metric,
    ).toBeUndefined();
  });
});

describe('AI search & Brave readiness', () => {
  it('evaluates RFC 9309 crawler rules without confusing training bots with search bots', () => {
    const robots = [
      '# Global policy',
      'User-agent: *',
      'Allow: /',
      'Disallow: /private/',
      '',
      'User-agent: ClaudeBot',
      'Disallow: /',
      '',
      'User-agent: OAI-SearchBot',
      'Disallow: /',
      'Allow: /docs$',
      '',
      'User-agent: ShapBot',
      'Disallow: /',
      'Allow: /',
    ].join('\r\n');

    const rootResults = evaluateAiCrawlersFromRobotsTxt(robots, '/');
    const byBot = new Map(rootResults.map((entry) => [entry.bot, entry]));

    expect(byBot.get('Googlebot')).toEqual({
      bot: 'Googlebot',
      allowed: true,
      matchedRule: 'Allow: /',
    });
    expect(byBot.get('Claude-SearchBot')).toEqual({
      bot: 'Claude-SearchBot',
      allowed: true,
      matchedRule: 'Allow: /',
    });
    expect(byBot.get('Claude-User')).toEqual({
      bot: 'Claude-User',
      allowed: true,
      matchedRule: 'Allow: /',
    });
    expect(byBot.get('OAI-SearchBot')).toEqual({
      bot: 'OAI-SearchBot',
      allowed: false,
      matchedRule: 'Disallow: /',
    });
    // Tie length on "/" breaks to Allow
    expect(byBot.get('ShapBot')).toEqual({
      bot: 'ShapBot',
      allowed: true,
      matchedRule: 'Allow: /',
    });

    // Empty Disallow in specific bot group overrides wildcard Disallow: /
    const overrideRobots = [
      'User-agent: *',
      'Disallow: /',
      '',
      'User-agent: Googlebot',
      'Disallow:',
    ].join('\n');
    const overrideResults = new Map(
      evaluateAiCrawlersFromRobotsTxt(overrideRobots, '/').map((entry) => [entry.bot, entry]),
    );
    expect(overrideResults.get('Googlebot')).toEqual({
      bot: 'Googlebot',
      allowed: true,
      matchedRule: null,
    });
    expect(overrideResults.get('Claude-SearchBot')?.allowed).toBe(false);

    // Longest rule wins & end anchor ($)
    const docsResults = new Map(
      evaluateAiCrawlersFromRobotsTxt(robots, '/docs').map((entry) => [entry.bot, entry]),
    );
    expect(docsResults.get('OAI-SearchBot')).toEqual({
      bot: 'OAI-SearchBot',
      allowed: true,
      matchedRule: 'Allow: /docs$',
    });
  });

  it('captures rootRedirectStatus and emits homepage-temp-redirect only for 302/307', async () => {
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const disabledDfs = {
      enabled: false,
      login: null,
      password: null,
      runCostLimitUsd: 2,
      dayCostLimitUsd: 5,
    };

    const makeRedirectFetch = (redirectStatus: number): typeof fetch =>
      (async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === 'https://redir.example/') {
          return new Response(null, {
            status: redirectStatus,
            headers: { location: '/en' },
          });
        }
        if (url === 'https://redir.example/en') {
          return new Response('<html><title>Localized Home Page</title><h1>Hi</h1></html>', {
            status: 200,
          });
        }
        if (url === 'https://redir.example/robots.txt') {
          return new Response('User-agent: Googlebot\nDisallow: /\n', { status: 200 });
        }
        if (url === 'https://redir.example/sitemap.xml') {
          return new Response('<urlset><url><loc>https://redir.example/en</loc></url></urlset>', {
            status: 200,
          });
        }
        return new Response('Not found', { status: 404 });
      }) as typeof fetch;

    const snap302 = await runLiveSiteSeoAudit({
      domain: 'redir.example',
      fetchImpl: makeRedirectFetch(302),
      lookup: publicLookup,
      dataForSeoConfig: disabledDfs,
      monidApiKey: null,
    });
    expect(snap302.technical.httpStatus).toBe(200);
    expect(snap302.technical.rootRedirectStatus).toBe(302);
    expect(snap302.technical.rootRedirectTarget).toBe('https://redir.example/en');
    expect(snap302.findings.some((f) => f.id === 'homepage-temp-redirect')).toBe(true);
    expect(snap302.findings.some((f) => f.id === 'ai-crawler-googlebot-blocked')).toBe(true);
    expect(snap302.findings.find((f) => f.id === 'ai-crawler-googlebot-blocked')?.severity).toBe(
      'critical',
    );
    expect(JSON.stringify(snap302)).not.toContain('—');

    const snap301 = await runLiveSiteSeoAudit({
      domain: 'redir.example',
      fetchImpl: makeRedirectFetch(301),
      lookup: publicLookup,
      dataForSeoConfig: disabledDfs,
      monidApiKey: null,
    });
    expect(snap301.technical.httpStatus).toBe(200);
    expect(snap301.technical.rootRedirectStatus).toBe(301);
    expect(snap301.findings.some((f) => f.id === 'homepage-temp-redirect')).toBe(false);
  });

  it('probes Brave Search with max-2-call cap, SafeSearch detection, fail-soft handling, and candidate sanitization', async () => {
    const unconfigured = await probeBraveSearchCoverage({
      hostname: 'example.com',
      sitemapSampleUrls: ['https://example.com/pricing'],
      monidApiKey: null,
    });
    expect(unconfigured.status).toBe('unconfigured');
    expect(unconfigured.indexedSampleCount).toBeNull();
    expect(unconfigured.safeSearchFiltered).toBeNull();
    expect(unconfigured.submitCandidates).toEqual([]);

    // Visible site (>2 moderate results) makes only 1 call
    const visibleCalls: Array<Record<string, unknown>> = [];
    const visible = await probeBraveSearchCoverage({
      hostname: 'visible.example',
      sitemapSampleUrls: [
        'https://visible.example/',
        'https://visible.example/pricing',
        'https://visible.example/pricing/',
        'https://visible.example/features?ref=1',
        'https://visible.example/login',
        'https://visible.example/auth/callback',
        'https://visible.example/admin',
        'https://visible.example/api/health',
        'http://visible.example/insecure',
        'https://other.example/page',
        'https://www.visible.example/about',
        'https://visible.example/docs',
      ],
      monidApiKey: 'test_key',
      runMonidImpl: (async (args: any) => {
        visibleCalls.push(args.query);
        return {
          runId: 'r1',
          costUsd: 0.00015,
          output: {
            organic_results: [
              { link: 'https://visible.example' },
              { link: 'https://www.visible.example/about/' },
              { link: 'https://visible.example/blog' },
              { link: 'https://unrelated.example/ignored' },
            ],
          },
        };
      }) as any,
    });
    expect(visibleCalls).toHaveLength(1);
    expect(visible.status).toBe('ok');
    expect(visible.indexedSampleCount).toBe(3);
    expect(visible.safeSearchFiltered).toBe(false);
    expect(visible.submitCandidates).toEqual([
      { url: 'https://visible.example/pricing', reason: 'missing_from_brave' },
      { url: 'https://visible.example/docs', reason: 'missing_from_brave' },
    ]);

    // SafeSearch suppressed (moderate=0, off=5) makes 2 calls and emits critical finding
    const filteredCalls: Array<Record<string, unknown>> = [];
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const filteredSnapshot = await runLiveSiteSeoAudit({
      domain: 'filtered.example',
      lookup: publicLookup,
      dataForSeoConfig: {
        enabled: false,
        login: null,
        password: null,
        runCostLimitUsd: 2,
        dayCostLimitUsd: 5,
      },
      monidApiKey: 'test_key',
      runMonidImpl: (async (args: any) => {
        filteredCalls.push(args.query);
        if (args.query.safesearch === 'moderate') {
          return { runId: 'r_mod', costUsd: 0.00015, output: { organic_results: [] } };
        }
        return {
          runId: 'r_off',
          costUsd: 0.00015,
          output: {
            organic_results: Array.from({ length: 5 }, (_, i) => ({
              link: `https://filtered.example/p-${i}`,
            })),
          },
        };
      }) as any,
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === 'https://filtered.example/') {
          return new Response('<html><title>Filtered Example Site</title><h1>Hi</h1></html>', {
            status: 200,
          });
        }
        if (url === 'https://filtered.example/robots.txt') {
          return new Response('User-agent: *\nAllow: /\n', { status: 200 });
        }
        if (url === 'https://filtered.example/sitemap.xml') {
          const urls = Array.from(
            { length: 12 },
            (_, i) => `<url><loc>https://filtered.example/p-${i}</loc></url>`,
          ).join('');
          return new Response(`<urlset>${urls}</urlset>`, { status: 200 });
        }
        return new Response('Not found', { status: 404 });
      }) as typeof fetch,
    });
    expect(filteredCalls).toHaveLength(2);
    expect(filteredSnapshot.technical.braveSearch?.safeSearchFiltered).toBe(true);
    expect(filteredSnapshot.technical.braveSearch?.safeSearchModerateCount).toBe(0);
    expect(filteredSnapshot.technical.braveSearch?.safeSearchOffCount).toBe(5);
    // URLs already confirmed indexed under safesearch=off must not be suggested as missing_from_brave
    expect(filteredSnapshot.technical.braveSearch?.submitCandidates).toEqual([
      { url: 'https://filtered.example/p-5', reason: 'missing_from_brave' },
      { url: 'https://filtered.example/p-6', reason: 'missing_from_brave' },
      { url: 'https://filtered.example/p-7', reason: 'missing_from_brave' },
      { url: 'https://filtered.example/p-8', reason: 'missing_from_brave' },
      { url: 'https://filtered.example/p-9', reason: 'missing_from_brave' },
    ]);
    expect(
      filteredSnapshot.findings.find((f) => f.id === 'brave-safesearch-filtered')?.severity,
    ).toBe('critical');
    expect(filteredSnapshot.findings.some((f) => f.id === 'brave-low-coverage')).toBe(false);

    // Sitemap XML files must never be proposed as submit-url candidates
    const withXml = await probeBraveSearchCoverage({
      hostname: 'xml.example',
      sitemapSampleUrls: ['https://xml.example/sitemap-pages.xml', 'https://xml.example/pricing'],
      monidApiKey: 'test_key',
      runMonidImpl: (async () => ({
        runId: 'r_xml',
        costUsd: 0.00015,
        output: { organic_results: [] },
      })) as any,
    });
    expect(withXml.submitCandidates).toEqual([
      { url: 'https://xml.example/pricing', reason: 'missing_from_brave' },
    ]);

    // Subsequent redirect-hop failure preserves firstHopStatus and firstHopLocation
    const brokenHop = await fetchWithUrlGuard({
      url: 'https://hop.example/',
      method: 'GET',
      timeoutMs: 4_000,
      maxBodyChars: 1024,
      accept: 'text/html',
      lookup: publicLookup,
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === 'https://hop.example/') {
          return new Response(null, { status: 302, headers: { location: '/next' } });
        }
        throw new Error('upstream_reset');
      }) as typeof fetch,
    });
    expect(brokenHop.firstHopStatus).toBe(302);
    expect(brokenHop.firstHopLocation).toBe('https://hop.example/next');
    expect(brokenHop.status).toBeNull();

    // Low coverage (moderate=1, off=1, not SafeSearch filtered) emits warning (>=10) or opportunity (5-9)
    const makeLowCoverageAudit = async (sitemapCount: number) =>
      runLiveSiteSeoAudit({
        domain: 'lowcov.example',
        lookup: publicLookup,
        dataForSeoConfig: {
          enabled: false,
          login: null,
          password: null,
          runCostLimitUsd: 2,
          dayCostLimitUsd: 5,
        },
        monidApiKey: 'test_key',
        runMonidImpl: (async () => ({
          runId: 'r_low',
          costUsd: 0.00015,
          output: { organic_results: [{ link: 'https://lowcov.example/' }] },
        })) as any,
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url =
            typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (url === 'https://lowcov.example/') {
            return new Response('<html><title>Low Coverage Example</title><h1>Hi</h1></html>', {
              status: 200,
            });
          }
          if (url === 'https://lowcov.example/robots.txt') {
            return new Response('User-agent: OAI-SearchBot\nDisallow: /\n', { status: 200 });
          }
          if (url === 'https://lowcov.example/sitemap.xml') {
            const urls = Array.from(
              { length: sitemapCount },
              (_, i) => `<url><loc>https://lowcov.example/p-${i}</loc></url>`,
            ).join('');
            return new Response(`<urlset>${urls}</urlset>`, { status: 200 });
          }
          return new Response('Not found', { status: 404 });
        }) as typeof fetch,
      });

    const lowCovWarn = await makeLowCoverageAudit(10);
    expect(lowCovWarn.findings.find((f) => f.id === 'brave-low-coverage')?.severity).toBe(
      'warning',
    );
    expect(lowCovWarn.findings.find((f) => f.id === 'ai-crawler-search-blocked')?.severity).toBe(
      'warning',
    );
    expect(lowCovWarn.findings.some((f) => f.id === 'ai-crawler-googlebot-blocked')).toBe(false);

    const lowCovOpp = await makeLowCoverageAudit(6);
    expect(lowCovOpp.findings.find((f) => f.id === 'brave-low-coverage')?.severity).toBe(
      'opportunity',
    );

    // Monid failure fails soft without throwing
    const errored = await probeBraveSearchCoverage({
      hostname: 'error.example',
      sitemapSampleUrls: ['https://error.example/'],
      monidApiKey: 'test_key',
      runMonidImpl: (async () => {
        throw new Error('monid_unreachable');
      }) as any,
    });
    expect(errored.status).toBe('error');
    expect(errored.indexedSampleCount).toBeNull();
    expect(errored.safeSearchFiltered).toBeNull();
    expect(errored.submitCandidates).toEqual([]);
  });

  it('keeps legacy snapshots without new optional fields fully backwards compatible', () => {
    const legacy = sampleSnapshot();
    expect(legacy.technical.rootRedirectStatus).toBeUndefined();
    expect(legacy.technical.aiCrawlers).toBeUndefined();
    expect(legacy.technical.braveSearch).toBeUndefined();
    expect(siteSeoAuditSnapshotSchema.parse(legacy)).toEqual(legacy);
    expect(parseStoredSeoAuditSnapshot({ _arcops_seo_audit: legacy }).snapshot).toEqual(legacy);
  });

  it('runLiveSiteSeoAudit emits Google sitemap hygiene findings for noindex, X-Robots-Tag, robots block, redirect/404, canonical mismatch, fake lastmod, and hreflang', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const urls = [
      'https://hygiene.example/legal/meta-noindex',
      'https://hygiene.example/legal/header-noindex',
      'https://hygiene.example/admin/secret',
      'https://hygiene.example/moved',
      'https://hygiene.example/alias',
      ...Array.from({ length: 5 }, (_, i) => `https://hygiene.example/ok-${i}`),
    ];
    const urlEntries = urls
      .map((u, idx) =>
        idx === 0
          ? `<url><loc>${u}</loc><lastmod>${today}</lastmod><xhtml:link rel="alternate" hreflang="es" href="/es/legal"/></url>`
          : `<url><loc>${u}</loc><lastmod>${today}</lastmod></url>`,
      )
      .join('');
    const snapshot = await runLiveSiteSeoAudit({
      domain: 'hygiene.example',
      dataForSeoConfig: {
        enabled: false,
        gateway: 'direct',
        login: null,
        password: null,
        runCostLimitUsd: 2,
        dayCostLimitUsd: 5,
      },
      monidApiKey: null,
      lookup: (async () => [{ address: '93.184.216.34', family: 4 }]) as any,
      fetchImpl: (async (rawUrl: string | URL | Request) => {
        const url = String(rawUrl);
        if (url === 'https://hygiene.example/') {
          return new Response(
            '<html><head><title>Hygiene Example Site Title</title><link rel="canonical" href="https://hygiene.example/"></head><body><h1>Hi</h1></body></html>',
            { status: 200 },
          );
        }
        if (url === 'https://hygiene.example/robots.txt') {
          return new Response('User-agent: *\nDisallow: /admin/\n', { status: 200 });
        }
        if (url === 'https://hygiene.example/sitemap.xml') {
          return new Response(
            `<urlset xmlns:xhtml="http://www.w3.org/1999/xhtml">${urlEntries}</urlset>`,
            { status: 200 },
          );
        }
        if (url.endsWith('/legal/meta-noindex')) {
          return new Response('<html><head><meta name="robots" content="noindex"></head></html>', {
            status: 200,
          });
        }
        if (url.endsWith('/legal/header-noindex')) {
          return new Response('<html></html>', {
            status: 200,
            headers: { 'x-robots-tag': 'noindex' },
          });
        }
        if (url.endsWith('/moved')) {
          return new Response('', {
            status: 301,
            headers: { location: 'https://hygiene.example/new' },
          });
        }
        if (url.endsWith('/alias')) {
          return new Response(
            '<html><head><link rel="canonical" href="https://hygiene.example/canonical-target"></head></html>',
            { status: 200 },
          );
        }
        return new Response(`<html><head><link rel="canonical" href="${url}"></head></html>`, {
          status: 200,
        });
      }) as typeof fetch,
    });

    const ids = new Set(snapshot.findings.map((f) => f.id));
    expect(ids.has('sitemap-robots-blocked')).toBe(true);
    expect(ids.has('sitemap-url-noindex')).toBe(true);
    expect(ids.has('sitemap-url-non-200')).toBe(true);
    expect(ids.has('sitemap-url-canonical-mismatch')).toBe(true);
    expect(ids.has('sitemap-fake-lastmod')).toBe(true);
    expect(ids.has('sitemap-hreflang-issues')).toBe(true);
  });
});
