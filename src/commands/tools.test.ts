import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { COMMANDS, DISPATCH_COMMANDS } from './index';
import { VERBS } from '../verbs/registry';

const MAIN = resolve(import.meta.dir, '..', 'main.ts');

let tmpHome: string;
let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
let requests: Array<{
  method: string;
  pathname: string;
  searchParams: Record<string, string>;
  body: unknown;
}> = [];

async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(
    [process.execPath, MAIN, ...args, '--api', baseUrl, '--token', 'test-token'],
    {
      env: { ...process.env, HOME: tmpHome, NO_COLOR: '1' },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

beforeAll(() => {
  tmpHome = mkdtempSync(join(tmpdir(), 'arcops-tools-test-'));
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const rawBody = req.method === 'GET' ? '' : await req.text();
      const body = rawBody ? JSON.parse(rawBody) : undefined;
      const searchParams: Record<string, string> = {};
      for (const [k, v] of url.searchParams.entries()) searchParams[k] = v;
      requests.push({ method: req.method, pathname: url.pathname, searchParams, body });

      if (url.pathname === '/api/sites' && req.method === 'GET') {
        return Response.json({
          sites: [{ id: 7, domain: 'acme.com', name: 'Acme' }],
        });
      }

      if (url.pathname === '/api/sites/7/tools/authority' && req.method === 'GET') {
        return Response.json({
          site: { id: 7, name: 'Acme', domain: 'acme.com' },
          snapshot: {
            weekStart: '2026-12-07',
            referringDomains: 142,
            referringMainDomains: 120,
            dofollowReferringDomains: 98,
            newReferringDomains: 5,
            lostReferringDomains: 1,
            backlinks: 890,
            brokenBacklinks: 2,
            domainRating: 34,
            ahrefsRank: 450000,
            rank: 34,
            spamScore: 3,
            brokenTargets: [
              {
                url: 'https://acme.com/old-guide',
                sourceUrl: 'https://blog.partner.dev/tools',
                sourceDomain: 'blog.partner.dev',
                statusCode: 404,
              },
            ],
            topReferringDomains: [
              { domain: 'github.com', backlinks: 45, rank: 96 },
            ],
            fetchedAt: '2026-12-10T09:00:00Z',
          },
          usage: null,
        });
      }

      if (url.pathname === '/api/sites/7/tools/authority/refresh' && req.method === 'POST') {
        return Response.json({
          site: { id: 7, name: 'Acme', domain: 'acme.com' },
          cached: false,
          snapshot: {
            weekStart: '2026-12-07',
            referringDomains: 145,
            referringMainDomains: 123,
            dofollowReferringDomains: 100,
            newReferringDomains: 3,
            lostReferringDomains: 0,
            backlinks: 902,
            brokenBacklinks: 0,
            domainRating: 35,
            ahrefsRank: 440000,
            rank: 35,
            spamScore: 2,
            brokenTargets: [],
            topReferringDomains: [],
            fetchedAt: '2026-12-10T09:30:00Z',
          },
          usage: {
            usage_uid: 'tuse_auth_1',
            billing_mode: 'credit_charged',
            cache_hit: false,
            raw_cost_micros: 12000,
            billed_cents: 3,
          },
        });
      }

      if (url.pathname === '/api/sites/7/seo-audit' && req.method === 'GET') {
        return Response.json({
          snapshot: {
            fetchedAt: '2026-12-10T08:00:00Z',
            rankedKeywordsTotal: 64,
            referringDomains: 142,
            backlinks: 890,
            brokenBacklinks: 2,
            domainRank: 34,
            findings: [
              {
                id: 'missing-meta-desc',
                severity: 'warning',
                title: 'Missing meta description on /pricing',
                detail: 'Meta description length is 0',
                metric: '0 chars',
                recommendation: 'Add a 140-160 character meta description',
                pageUrl: 'https://acme.com/pricing',
              },
            ],
          },
        });
      }

      if (url.pathname === '/api/sites/7/tools/seo/keywords' && req.method === 'POST') {
        return Response.json({
          site: { id: 7, name: 'Acme', domain: 'acme.com' },
          location_name: 'United States',
          language_name: 'English',
          seeds: (body as { seeds: string[] }).seeds,
          rows: [
            {
              keyword: 'ai video api',
              searchVolume: 2400,
              cpcUsd: 3.45,
              competition: 0.42,
              intent: 'commercial',
            },
          ],
          seed_coverage: [{ keyword: 'ai video api', status: 'measured' }],
          usage: {
            usage_uid: 'tuse_kw_1',
            billing_mode: 'included_quota',
            cache_hit: false,
            raw_cost_micros: 20000,
            billed_cents: 5,
          },
        });
      }

      if (url.pathname === '/api/sites/7/tools/seo/serp' && req.method === 'POST') {
        return Response.json({
          site: { id: 7, name: 'Acme', domain: 'acme.com' },
          location_name: 'United States',
          language_name: 'English',
          results: [
            {
              keyword: 'acme pricing',
              items: [
                {
                  rank: 1,
                  title: 'Acme Pricing Plans',
                  url: 'https://acme.com/pricing',
                  domain: 'acme.com',
                  description: 'Transparent pricing',
                },
              ],
            },
          ],
          usage: {
            usage_uid: 'tuse_serp_1',
            billing_mode: 'cache_hit',
            cache_hit: true,
            raw_cost_micros: 0,
            billed_cents: 0,
          },
        });
      }

      if (url.pathname === '/api/workspace/tools/usage' && req.method === 'GET') {
        return Response.json({
          days: Number(searchParams.days ?? 30),
          since: '2026-11-10T00:00:00Z',
          summary: {
            total_calls: 3,
            succeeded_calls: 3,
            cache_hits: 1,
            failed_calls: 0,
            refunded_calls: 0,
            total_raw_cost_micros: 32000,
            total_billed_cents: 8,
            by_tool: [
              {
                tool_name: 'seo_keywords',
                calls: 2,
                cache_hits: 1,
                raw_cost_micros: 20000,
                billed_cents: 5,
              },
            ],
            by_billing_mode: [
              {
                billing_mode: 'included_quota',
                calls: 2,
                raw_cost_micros: 32000,
                billed_cents: 8,
              },
            ],
          },
          entries: [
            {
              usage_uid: 'tuse_kw_1',
              site_id: 7,
              site_domain: 'acme.com',
              actor_type: 'api_token',
              tool_name: 'seo_keywords',
              provider: 'dataforseo',
              billing_mode: 'included_quota',
              cache_hit: false,
              raw_cost_micros: 20000,
              billed_cents: 5,
              status: 'succeeded',
              created_at: '2026-12-10T09:15:00Z',
              completed_at: '2026-12-10T09:15:02Z',
            },
          ],
        });
      }

      return Response.json({ error: { code: 'not_found', message: `Unhandled ${req.method} ${url.pathname}` } }, { status: 404 });
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server?.stop(true);
  if (tmpHome) rmSync(tmpHome, { recursive: true, force: true });
});

beforeEach(() => {
  requests = [];
});

describe('Track 2 managed authority, SEO, and tools commands', () => {
  test('registers all 6 managed tool verbs in VERBS, COMMANDS, and DISPATCH_COMMANDS', () => {
    const expectedIds = [
      'authority:snapshot',
      'authority:broken',
      'seo:audit',
      'seo:keywords',
      'seo:serp',
      'tools:usage',
    ];
    for (const id of expectedIds) {
      expect(VERBS.some((v) => v.id === id), `VERBS missing ${id}`).toBe(true);
      expect(COMMANDS.some((c) => c.path.join(':') === id), `COMMANDS missing ${id}`).toBe(true);
      expect(DISPATCH_COMMANDS.some((c) => c.path.join(':') === id), `DISPATCH missing ${id}`).toBe(true);
    }
  });

  test('authority snapshot supports cached GET and --refresh POST in json & table modes', async () => {
    const getRes = await runCli(['authority', 'snapshot', 'acme.com', '--output', 'json']);
    expect(getRes.code, getRes.stderr).toBe(0);
    expect(requests.map((r) => `${r.method} ${r.pathname}`)).toEqual([
      'GET /api/sites',
      'GET /api/sites/7/tools/authority',
    ]);
    expect(JSON.parse(getRes.stdout).snapshot.referringDomains).toBe(142);

    requests = [];
    const postRes = await runCli(['authority', 'snapshot', '7', '--refresh', '--output', 'table']);
    expect(postRes.code, postRes.stderr).toBe(0);
    expect(requests.map((r) => `${r.method} ${r.pathname}`)).toEqual([
      'GET /api/sites',
      'POST /api/sites/7/tools/authority/refresh',
    ]);
    expect(postRes.stdout).toContain('referring_domains');
    expect(postRes.stdout).toContain('145');
    expect(postRes.stdout).toContain('credit_charged');
  });

  test('authority broken lists verified broken backlink targets', async () => {
    const jsonRes = await runCli(['authority', 'broken', '7', '--output', 'json']);
    expect(jsonRes.code, jsonRes.stderr).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as { broken_targets: Array<{ url: string }> };
    expect(parsed.broken_targets).toHaveLength(1);
    expect(parsed.broken_targets[0]?.url).toBe('https://acme.com/old-guide');

    const tableRes = await runCli(['authority', 'broken', '7', '--output', 'table']);
    expect(tableRes.code, tableRes.stderr).toBe(0);
    expect(tableRes.stdout).toContain('https://acme.com/old-guide');
    expect(tableRes.stdout).toContain('blog.partner.dev');
  });

  test('seo audit fetches /api/sites/:id/seo-audit and renders findings table', async () => {
    const res = await runCli(['seo', 'audit', '7', '--output', 'table']);
    expect(res.code, res.stderr).toBe(0);
    expect(requests.map((r) => `${r.method} ${r.pathname}`)).toEqual([
      'GET /api/sites',
      'GET /api/sites/7/seo-audit',
    ]);
    expect(res.stdout).toContain('Missing meta description on /pricing');
    expect(res.stderr).toContain('ranked_keywords=64');
  });

  test('seo keywords posts seeds/country/language and rejects empty --seeds with exit 2', async () => {
    const bad = await runCli(['seo', 'keywords', '7']);
    expect(bad.code).toBe(2);
    expect(requests).toHaveLength(0);

    const res = await runCli([
      'seo',
      'keywords',
      '7',
      '--seeds',
      'ai video, video api',
      '--country',
      'US',
      '--language',
      'en',
      '--output',
      'table',
    ]);
    expect(res.code, res.stderr).toBe(0);
    expect(requests[1]?.pathname).toBe('/api/sites/7/tools/seo/keywords');
    expect(requests[1]?.body).toEqual({
      seeds: ['ai video', 'video api'],
      country: 'US',
      language: 'en',
    });
    expect(res.stdout).toContain('ai video api');
    expect(res.stdout).toContain('2400');
  });

  test('seo serp posts queries/country/language and rejects missing --queries with exit 2', async () => {
    const bad = await runCli(['seo', 'serp', '7', '--queries', ' , ']);
    expect(bad.code).toBe(2);
    expect(requests).toHaveLength(0);

    const res = await runCli([
      'seo',
      'serp',
      '7',
      '--queries',
      'acme pricing,acme review',
      '--country',
      'US',
      '--language',
      'en',
      '--output',
      'table',
    ]);
    expect(res.code, res.stderr).toBe(0);
    expect(requests[1]?.pathname).toBe('/api/sites/7/tools/seo/serp');
    expect(requests[1]?.body).toEqual({
      queries: ['acme pricing', 'acme review'],
      country: 'US',
      language: 'en',
    });
    expect(res.stdout).toContain('Acme Pricing Plans');
    expect(res.stderr).toContain('cache hit');
  });

  test('tools usage queries /api/workspace/tools/usage and validates --days', async () => {
    const bad = await runCli(['tools', 'usage', '--days', '0']);
    expect(bad.code).toBe(2);
    expect(requests).toHaveLength(0);

    const res = await runCli(['tools', 'usage', '--days', '30', '--output', 'table']);
    expect(res.code, res.stderr).toBe(0);
    expect(requests[0]?.pathname).toBe('/api/workspace/tools/usage');
    expect(requests[0]?.searchParams.days).toBe('30');
    expect(res.stdout).toContain('tuse_kw_1');
    expect(res.stdout).toContain('seo_keywords');
    expect(res.stderr).toContain('calls=3');
  });
});
