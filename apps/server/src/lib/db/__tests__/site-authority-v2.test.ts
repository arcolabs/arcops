import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { DBOrTx } from '@/db/types';
import {
  applyInboundPlacementTransition,
  computePlacementAttributionMetrics,
  evaluatePlacementVerificationOutcome,
  extractIndexedSnapshotDomains,
  extractSameOriginRedirectCandidates,
  findActivePlacementsBySenderDomain,
  isJsRenderedSpaShell,
  isJsonContentType,
  listSiteAuthorityPlacements,
  materializeLegacyDirectorySubmissionsForSite,
  retireSiteAuthorityPlacements,
  runScheduledAuthorityPlacementsVerify,
  upsertSiteAuthorityPlacements,
  verifyOutboundRedirectLinks,
  verifyPlacementJsonLinks,
  verifySiteAuthorityPlacementsLiveWithDb,
  type VerifySiteAuthorityPlacementsOptions,
} from '../site-authority';
import type { TenantScope } from '../internal';

const pgDialect = new PgDialect();
const publicLookup = async () => [{ address: '151.101.1.195', family: 4 }];
const privateLookup = async () => [{ address: '127.0.0.1', family: 4 }];

function sqlToString(query: SQL): string {
  return pgDialect.sqlToQuery(query).sql;
}

/** Minimal chainable Drizzle-like query stub returning a fixed rows array on await/limit/orderBy. */
function makeSelectChain<T>(rows: T[]) {
  const result = Promise.resolve(rows);
  const chain: Record<string, unknown> = {
    from: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    where: () => chain,
    groupBy: () => chain,
    orderBy: () => chain,
    limit: () => result,
    for: () => chain,
    then: (onFulfilled: (v: T[]) => unknown, onRejected?: (e: unknown) => unknown) =>
      result.then(onFulfilled, onRejected),
  };
  return chain;
}

describe('Authority v2 — migration 0123 expand-only invariants', () => {
  const migrationsDir = path.join(import.meta.dir, '../../../db/migrations');
  const journalPath = path.join(migrationsDir, 'meta/_journal.json');
  const sqlPath = path.join(migrationsDir, '0123_authority_v2_ledger.sql');

  test('migration 0123 has unique idx/tag in _journal.json immediately after 0122', () => {
    const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
      entries: Array<{ idx: number; tag: string; when: number }>;
    };
    const indices = journal.entries.map((e) => e.idx);
    const tags = journal.entries.map((e) => e.tag);
    expect(new Set(indices).size).toBe(indices.length);
    expect(new Set(tags).size).toBe(tags.length);

    const idx123Pos = journal.entries.findIndex((e) => e.idx === 123);
    expect(idx123Pos).toBeGreaterThan(0);
    expect(journal.entries[idx123Pos - 1]?.idx).toBe(122);
    expect(journal.entries[idx123Pos - 1]?.tag).toBe('0122_cooing_bromley');
    expect(journal.entries[idx123Pos]?.idx).toBe(123);
    expect(journal.entries[idx123Pos]?.tag).toBe('0123_authority_v2_ledger');
  });

  test('migration 0123 SQL is strictly backward-compatible expand-only', () => {
    const sqlText = readFileSync(sqlPath, 'utf8');
    expect(sqlText).not.toMatch(/\bDROP\s+COLUMN\b/i);
    expect(sqlText).not.toMatch(/\bRENAME\s+COLUMN\b/i);
    expect(sqlText).not.toMatch(/\bDROP\s+TABLE\b/i);
    expect(sqlText).not.toMatch(/\bTRUNCATE\b/i);
    expect(sqlText).not.toMatch(/\bALTER\s+COLUMN\b.*\bTYPE\b/i);

    for (const col of [
      '"cost_cents" integer',
      '"badge_required" boolean DEFAULT false NOT NULL',
      '"follow_up_at" timestamp with time zone',
      '"owner_channel" text',
      '"inbox_thread_id" integer',
      '"last_verify_status" text',
      '"last_verify_http_code" integer',
      '"consecutive_verify_misses" integer DEFAULT 0 NOT NULL',
      '"live_at" timestamp with time zone',
      '"kind" text',
      '"default_cost_cents" integer',
      '"expected_link_rel" text',
      '"dr_estimate" integer',
    ]) {
      expect(sqlText).toContain(col);
    }
    expect(sqlText).toContain('REFERENCES "public"."inbox_threads"("id") ON DELETE set null');
    expect(sqlText).toContain(
      `('planned', 'submitted', 'needs_verification', 'live', 'lost', 'rejected')`,
    );
    expect(sqlText).toContain(`'authority_placement_regression'`);
    expect(sqlText).toContain(
      `SET "live_at" = COALESCE("verified_at", "submitted_at", "created_at")`,
    );
    expect(sqlText).toContain(`INSERT INTO "site_authority_placements"`);
    expect(sqlText).toContain(`ON CONFLICT ("site_id", "placement_key") DO NOTHING`);
  });
});

describe('Authority v2 — 2-miss threshold & regression evaluation', () => {
  test('requires 2 consecutive misses before downgrading live -> lost and resets on hit', () => {
    const miss1 = evaluatePlacementVerificationOutcome({
      currentStatus: 'live',
      currentLinkRel: 'dofollow',
      currentConsecutiveMisses: 0,
      outcome: { kind: 'miss', verifyStatus: 'missing_link', httpCode: 200 },
    });
    expect(miss1).toEqual({
      nextStatus: 'live',
      nextLinkRel: 'dofollow',
      nextConsecutiveMisses: 1,
      lastVerifyStatus: 'missing_link',
      lastVerifyHttpCode: 200,
      downgradedToLost: false,
      relDriftedToNofollow: false,
    });

    const miss2 = evaluatePlacementVerificationOutcome({
      currentStatus: miss1.nextStatus,
      currentLinkRel: miss1.nextLinkRel,
      currentConsecutiveMisses: miss1.nextConsecutiveMisses,
      outcome: { kind: 'miss', verifyStatus: 'http_error', httpCode: 404 },
    });
    expect(miss2).toEqual({
      nextStatus: 'lost',
      nextLinkRel: 'dofollow',
      nextConsecutiveMisses: 2,
      lastVerifyStatus: 'http_error',
      lastVerifyHttpCode: 404,
      downgradedToLost: true,
      relDriftedToNofollow: false,
    });

    const recovered = evaluatePlacementVerificationOutcome({
      currentStatus: 'live',
      currentLinkRel: 'dofollow',
      currentConsecutiveMisses: 1,
      outcome: { kind: 'matched', linkRel: 'dofollow', httpCode: 200 },
    });
    expect(recovered.nextConsecutiveMisses).toBe(0);
    expect(recovered.lastVerifyStatus).toBe('verified');
    expect(recovered.downgradedToLost).toBe(false);
    expect(recovered.relDriftedToNofollow).toBe(false);
  });

  test('detects dofollow -> nofollow drift and ignores transient errors', () => {
    const drifted = evaluatePlacementVerificationOutcome({
      currentStatus: 'live',
      currentLinkRel: 'dofollow',
      currentConsecutiveMisses: 0,
      outcome: { kind: 'matched', linkRel: 'nofollow', httpCode: 200 },
    });
    expect(drifted.relDriftedToNofollow).toBe(true);
    expect(drifted.nextStatus).toBe('live');
    expect(drifted.nextLinkRel).toBe('nofollow');

    const cfBlocked = evaluatePlacementVerificationOutcome({
      currentStatus: 'live',
      currentLinkRel: 'dofollow',
      currentConsecutiveMisses: 1,
      outcome: { kind: 'transient', verifyStatus: 'cf_blocked', httpCode: 403 },
    });
    expect(cfBlocked.nextStatus).toBe('live');
    expect(cfBlocked.nextConsecutiveMisses).toBe(1);
    expect(cfBlocked.downgradedToLost).toBe(false);
  });
});

describe('Authority v2 — 1-hop outbound redirect detection', () => {
  test('extracts same-origin /visit, /go, /out links and ignores cross-origin or unrelated paths', () => {
    const html = `
      <a href="/startups/exampleloop/visit">Visit Website</a>
      <a href="https://betalist.com/go/exampleloop" rel="nofollow">Go</a>
      <a href="/out/launch" rel="noopener">Out</a>
      <a href="https://other.example/visit/exampleloop">Cross-origin ignored</a>
      <a href="/pricing">Unrelated path</a>
    `;
    const candidates = extractSameOriginRedirectCandidates(
      html,
      'https://betalist.com/startups/exampleloop',
    );
    expect(candidates).toEqual([
      { url: 'https://betalist.com/startups/exampleloop/visit', linkRel: 'dofollow' },
      { url: 'https://betalist.com/go/exampleloop', linkRel: 'nofollow' },
      { url: 'https://betalist.com/out/launch', linkRel: 'dofollow' },
    ]);
  });

  test('follows 1-hop HEAD on /visit and verifies BetaList-style 301 dofollow redirect', async () => {
    const calls: Array<{ url: string; method?: string; redirect?: string }> = [];
    const res = await verifyOutboundRedirectLinks({
      html: `<main><a href="/startups/exampleloop/visit">Visit site</a></main>`,
      listingUrl: 'https://betalist.com/startups/exampleloop',
      siteDomain: 'loop.example.com',
      targetUrls: ['https://loop.example.com'],
      lookup: publicLookup,
      fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), method: init?.method, redirect: init?.redirect });
        return new Response(null, {
          status: 301,
          headers: { location: 'https://loop.example.com/?utm_source=betalist' },
        });
      }) as unknown as typeof fetch,
    });

    expect(calls).toEqual([
      {
        url: 'https://betalist.com/startups/exampleloop/visit',
        method: 'HEAD',
        redirect: 'manual',
      },
    ]);
    expect(res).toEqual({
      matched: true,
      matchedUrls: ['https://loop.example.com/?utm_source=betalist'],
      linkRel: 'dofollow',
    });
  });

  test('blocks 1-hop HEAD when candidate resolves to a private IP (SSRF guard)', async () => {
    let fetchCalled = false;
    const res = await verifyOutboundRedirectLinks({
      html: `<a href="/visit/internal">Visit</a>`,
      listingUrl: 'https://betalist.com/startups/exampleloop',
      siteDomain: 'loop.example.com',
      targetUrls: ['https://loop.example.com'],
      lookup: privateLookup,
      fetchFn: (async () => {
        fetchCalled = true;
        return new Response(null, {
          status: 301,
          headers: { location: 'https://loop.example.com' },
        });
      }) as unknown as typeof fetch,
    });
    expect(fetchCalled).toBe(false);
    expect(res.matched).toBe(false);
    expect(res.transient).toBeUndefined();
  });

  test('distinguishes transient 403/429/5xx and timeout redirect probe errors from confirmed missing_link', async () => {
    const res503 = await verifyOutboundRedirectLinks({
      html: `<a href="/startups/exampleloop/visit">Visit</a>`,
      listingUrl: 'https://betalist.com/startups/exampleloop',
      siteDomain: 'loop.example.com',
      targetUrls: ['https://loop.example.com'],
      lookup: publicLookup,
      fetchFn: (async () =>
        new Response('Service Unavailable', {
          status: 503,
          headers: { server: 'cloudflare', 'cf-ray': 'abc123' },
        })) as unknown as typeof fetch,
    });
    expect(res503.matched).toBe(false);
    expect(res503.transient).toEqual({ verifyStatus: 'cf_blocked', httpCode: 503 });

    const res429 = await verifyOutboundRedirectLinks({
      html: `<a href="/startups/exampleloop/visit">Visit</a>`,
      listingUrl: 'https://betalist.com/startups/exampleloop',
      siteDomain: 'loop.example.com',
      targetUrls: ['https://loop.example.com'],
      lookup: publicLookup,
      fetchFn: (async () =>
        new Response('Too Many Requests', { status: 429 })) as unknown as typeof fetch,
    });
    expect(res429.matched).toBe(false);
    expect(res429.transient).toEqual({ verifyStatus: 'http_error', httpCode: 429 });

    const resTimeout = await verifyOutboundRedirectLinks({
      html: `<a href="/startups/exampleloop/visit">Visit</a>`,
      listingUrl: 'https://betalist.com/startups/exampleloop',
      siteDomain: 'loop.example.com',
      targetUrls: ['https://loop.example.com'],
      lookup: publicLookup,
      fetchFn: (async () => {
        const err = new Error('The operation timed out');
        err.name = 'TimeoutError';
        throw err;
      }) as unknown as typeof fetch,
    });
    expect(resTimeout.matched).toBe(false);
    expect(resTimeout.transient).toEqual({ verifyStatus: 'timeout', httpCode: null });
  });
});

describe('Authority v2 — live verification DB flow & regression ops_issues upsert', () => {
  function createVerifyHarness(
    initialRow: Record<string, unknown>,
    opts: { returningRows?: Array<{ id: number }> } = {},
  ) {
    const updates: Array<Record<string, unknown>> = [];
    const updateWheres: string[] = [];
    const executedSqls: string[] = [];
    const upsertedIssues: Array<Record<string, unknown>> = [];
    const resolvedFingerprints: string[] = [];
    let selectCall = 0;

    const fakeDb = {
      execute: async (query: SQL) => {
        executedSqls.push(sqlToString(query));
        return [];
      },
      select: () => {
        selectCall += 1;
        if (selectCall === 1) {
          return makeSelectChain([{ id: 130, domain: 'loop.example.com' }]);
        }
        return makeSelectChain([initialRow]);
      },
      update: () => ({
        set: (payload: Record<string, unknown>) => {
          updates.push(payload);
          return {
            where: (whereExpr: SQL) => {
              updateWheres.push(sqlToString(whereExpr));
              const returned = opts.returningRows ?? [{ id: Number(initialRow.id ?? 1) }];
              return {
                returning: () => Promise.resolve(returned),
                then: (onFulfilled: (v: unknown[]) => unknown) =>
                  Promise.resolve(returned).then(onFulfilled),
              };
            },
          };
        },
      }),
    } as unknown as DBOrTx;

    const upsertIssueFn = (async (input: Record<string, unknown>) => {
      upsertedIssues.push(input);
      return { issue: { id: 1 }, action: 'created' };
    }) as unknown as VerifySiteAuthorityPlacementsOptions['upsertIssueFn'];

    const resolveIssueFn = (async (_orgId: string, _siteId: number, fp: string) => {
      resolvedFingerprints.push(fp);
      return null;
    }) as unknown as VerifySiteAuthorityPlacementsOptions['resolveIssueFn'];

    return {
      fakeDb,
      updates,
      updateWheres,
      executedSqls,
      upsertedIssues,
      resolvedFingerprints,
      upsertIssueFn,
      resolveIssueFn,
    };
  }

  test('miss #1 keeps live placement active without ops_issue; miss #2 marks lost and upserts ops_issue', async () => {
    const baseRow = {
      id: 42,
      orgId: 'org-1',
      siteId: 130,
      placementKey: 'directory:betalist.com',
      kind: 'directory',
      sourceDomain: 'betalist.com',
      title: 'BetaList',
      listingUrl: 'https://betalist.com/startups/exampleloop',
      targetUrls: ['https://loop.example.com'],
      status: 'live',
      linkRel: 'dofollow',
      directoryId: null,
      consecutiveVerifyMisses: 0,
    };

    const h1 = createVerifyHarness(baseRow);
    const res1 = await verifySiteAuthorityPlacementsLiveWithDb(h1.fakeDb, 'org-1', 130, {
      lookup: publicLookup,
      upsertIssueFn: h1.upsertIssueFn,
      resolveIssueFn: h1.resolveIssueFn,
      fetchImpl: (async () =>
        new Response('<html>No link here</html>', { status: 200 })) as unknown as typeof fetch,
    });
    expect(res1).toEqual({ verifiedCount: 1, liveCount: 0, lostCount: 0 });
    expect(h1.updates[0]).toMatchObject({
      status: 'live',
      lastVerifyStatus: 'missing_link',
      lastVerifyHttpCode: 200,
      consecutiveVerifyMisses: 1,
    });
    expect(h1.upsertedIssues).toHaveLength(0);

    const h2 = createVerifyHarness({ ...baseRow, consecutiveVerifyMisses: 1 });
    const res2 = await verifySiteAuthorityPlacementsLiveWithDb(h2.fakeDb, 'org-1', 130, {
      lookup: publicLookup,
      upsertIssueFn: h2.upsertIssueFn,
      resolveIssueFn: h2.resolveIssueFn,
      fetchImpl: (async () =>
        new Response('Not Found', { status: 404 })) as unknown as typeof fetch,
    });
    expect(res2).toEqual({ verifiedCount: 1, liveCount: 0, lostCount: 1 });
    expect(h2.updates[0]).toMatchObject({
      status: 'lost',
      lastVerifyStatus: 'http_error',
      lastVerifyHttpCode: 404,
      consecutiveVerifyMisses: 2,
    });
    expect(h2.upsertedIssues).toHaveLength(1);
    expect(h2.upsertedIssues[0]).toMatchObject({
      orgId: 'org-1',
      siteId: 130,
      kind: 'authority_placement_regression',
      severity: 'warning',
      fingerprint: 'authority_placement_regression:directory:betalist.com:lost',
    });
  });

  test('dofollow -> nofollow regression upserts bounded ops_issue warning', async () => {
    const h = createVerifyHarness({
      id: 43,
      orgId: 'org-1',
      siteId: 130,
      placementKey: 'directory:saashub.com',
      kind: 'directory',
      sourceDomain: 'saashub.com',
      title: 'SaaSHub',
      listingUrl: 'https://www.saashub.com/exampleloop-app',
      targetUrls: ['https://loop.example.com'],
      status: 'live',
      linkRel: 'dofollow',
      directoryId: null,
      consecutiveVerifyMisses: 0,
    });

    const res = await verifySiteAuthorityPlacementsLiveWithDb(h.fakeDb, 'org-1', 130, {
      lookup: publicLookup,
      upsertIssueFn: h.upsertIssueFn,
      resolveIssueFn: h.resolveIssueFn,
      fetchImpl: (async () =>
        new Response('<a href="https://loop.example.com" rel="nofollow noopener">Visit</a>', {
          status: 200,
        })) as unknown as typeof fetch,
    });

    expect(res).toEqual({ verifiedCount: 1, liveCount: 1, lostCount: 0 });
    expect(h.updates[0]).toMatchObject({
      status: 'live',
      linkRel: 'nofollow',
      lastVerifyStatus: 'verified',
      lastVerifyHttpCode: 200,
      consecutiveVerifyMisses: 0,
    });
    expect(h.upsertedIssues).toHaveLength(1);
    expect(h.upsertedIssues[0]).toMatchObject({
      orgId: 'org-1',
      siteId: 130,
      kind: 'authority_placement_regression',
      severity: 'warning',
      fingerprint: 'authority_placement_regression:directory:saashub.com:rel_drift',
    });
  });

  test('promotes submitted placement to live via 1-hop /visit redirect', async () => {
    const h = createVerifyHarness({
      id: 44,
      orgId: 'org-1',
      siteId: 130,
      placementKey: 'directory:betalist.com',
      kind: 'directory',
      sourceDomain: 'betalist.com',
      title: 'BetaList',
      listingUrl: 'https://betalist.com/startups/exampleloop',
      targetUrls: ['https://loop.example.com'],
      status: 'submitted',
      linkRel: 'unknown',
      directoryId: null,
      consecutiveVerifyMisses: 0,
    });

    const res = await verifySiteAuthorityPlacementsLiveWithDb(h.fakeDb, 'org-1', 130, {
      lookup: publicLookup,
      upsertIssueFn: h.upsertIssueFn,
      resolveIssueFn: h.resolveIssueFn,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === 'HEAD' && String(url).endsWith('/visit')) {
          return new Response(null, {
            status: 301,
            headers: { location: 'https://loop.example.com/' },
          });
        }
        return new Response('<a href="/startups/exampleloop/visit">Visit</a>', { status: 200 });
      }) as unknown as typeof fetch,
    });

    expect(res).toEqual({ verifiedCount: 1, liveCount: 1, lostCount: 0 });
    expect(h.updates[0]).toMatchObject({
      status: 'live',
      linkRel: 'dofollow',
      lastVerifyStatus: 'verified',
      lastVerifyHttpCode: 200,
      consecutiveVerifyMisses: 0,
    });
  });

  test('preserves live status and consecutiveVerifyMisses when 1-hop /visit redirect hits transient 503 or timeout', async () => {
    const h = createVerifyHarness({
      id: 45,
      orgId: 'org-1',
      siteId: 130,
      placementKey: 'directory:betalist.com',
      kind: 'directory',
      sourceDomain: 'betalist.com',
      title: 'BetaList',
      listingUrl: 'https://betalist.com/startups/exampleloop',
      targetUrls: ['https://loop.example.com'],
      status: 'live',
      linkRel: 'dofollow',
      directoryId: null,
      consecutiveVerifyMisses: 1,
    });

    const res = await verifySiteAuthorityPlacementsLiveWithDb(h.fakeDb, 'org-1', 130, {
      lookup: publicLookup,
      upsertIssueFn: h.upsertIssueFn,
      resolveIssueFn: h.resolveIssueFn,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        if (init?.method === 'HEAD' && String(url).endsWith('/visit')) {
          return new Response('Rate limited', { status: 429 });
        }
        return new Response('<a href="/startups/exampleloop/visit">Visit</a>', { status: 200 });
      }) as unknown as typeof fetch,
    });

    expect(res).toEqual({ verifiedCount: 0, liveCount: 0, lostCount: 0 });
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0]).toMatchObject({
      lastVerifyStatus: 'http_error',
      lastVerifyHttpCode: 429,
    });
    expect(h.updates[0]).not.toHaveProperty('status');
    expect(h.updates[0]).not.toHaveProperty('consecutiveVerifyMisses');
    expect(h.upsertedIssues).toHaveLength(0);
  });

  test('filters out planned/rejected/lost placements before maxPlacements limit and never re-promotes rejected rows', async () => {
    const fetchedUrls: string[] = [];
    const updates: Array<Record<string, unknown>> = [];
    let selectCall = 0;
    const mixedRows = [
      {
        id: 1,
        orgId: 'org-1',
        siteId: 130,
        placementKey: 'directory:planned.example',
        kind: 'directory',
        sourceDomain: 'planned.example',
        title: 'Planned',
        listingUrl: 'https://planned.example/app',
        targetUrls: ['https://loop.example.com'],
        status: 'planned',
        linkRel: 'unknown',
        directoryId: null,
        consecutiveVerifyMisses: 0,
      },
      {
        id: 2,
        orgId: 'org-1',
        siteId: 130,
        placementKey: 'directory:rejected.example',
        kind: 'directory',
        sourceDomain: 'rejected.example',
        title: 'Rejected',
        listingUrl: 'https://rejected.example/app',
        targetUrls: ['https://loop.example.com'],
        status: 'rejected',
        linkRel: 'unknown',
        directoryId: null,
        consecutiveVerifyMisses: 0,
      },
      {
        id: 3,
        orgId: 'org-1',
        siteId: 130,
        placementKey: 'directory:lost.example',
        kind: 'directory',
        sourceDomain: 'lost.example',
        title: 'Lost',
        listingUrl: 'https://lost.example/app',
        targetUrls: ['https://loop.example.com'],
        status: 'lost',
        linkRel: 'dofollow',
        directoryId: null,
        consecutiveVerifyMisses: 2,
      },
      {
        id: 4,
        orgId: 'org-1',
        siteId: 130,
        placementKey: 'directory:active.example',
        kind: 'directory',
        sourceDomain: 'active.example',
        title: 'Active',
        listingUrl: 'https://active.example/app',
        targetUrls: ['https://loop.example.com'],
        status: 'submitted',
        linkRel: 'unknown',
        directoryId: null,
        consecutiveVerifyMisses: 0,
      },
    ];

    const fakeDb = {
      execute: async () => [],
      select: () => {
        selectCall += 1;
        if (selectCall === 1) return makeSelectChain([{ id: 130, domain: 'loop.example.com' }]);
        return makeSelectChain(mixedRows);
      },
      update: () => ({
        set: (payload: Record<string, unknown>) => {
          updates.push(payload);
          return {
            where: () => ({
              returning: () => Promise.resolve([{ id: 4 }]),
            }),
          };
        },
      }),
    } as unknown as DBOrTx;

    const res = await verifySiteAuthorityPlacementsLiveWithDb(fakeDb, 'org-1', 130, {
      maxPlacements: 1,
      lookup: publicLookup,
      upsertIssueFn: (async () => ({
        issue: { id: 1 },
        action: 'created',
      })) as unknown as VerifySiteAuthorityPlacementsOptions['upsertIssueFn'],
      resolveIssueFn: (async () =>
        null) as unknown as VerifySiteAuthorityPlacementsOptions['resolveIssueFn'],
      fetchImpl: (async (url: string | URL | Request) => {
        fetchedUrls.push(String(url));
        return new Response('<a href="https://loop.example.com">Visit</a>', { status: 200 });
      }) as unknown as typeof fetch,
    });

    expect(fetchedUrls).toEqual(['https://active.example/app']);
    expect(res).toEqual({ verifiedCount: 1, liveCount: 1, lostCount: 0 });
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ status: 'live' });

    // Even direct outcome evaluation must never re-promote a rejected placement.
    const rejectedEval = evaluatePlacementVerificationOutcome({
      currentStatus: 'rejected',
      currentLinkRel: 'unknown',
      currentConsecutiveMisses: 0,
      outcome: { kind: 'matched', linkRel: 'dofollow', httpCode: 200 },
    });
    expect(rejectedEval.nextStatus).toBe('rejected');

    // Non-positive virtual IDs passed explicitly must return 0 without broadening to all placements.
    let broadened = false;
    const negRes = await verifySiteAuthorityPlacementsLiveWithDb(
      {
        select: () => makeSelectChain([{ id: 130, domain: 'loop.example.com' }]),
      } as unknown as DBOrTx,
      'org-1',
      130,
      {
        placementIds: [-500],
        lookup: publicLookup,
        fetchImpl: (async () => {
          broadened = true;
          return new Response('', { status: 200 });
        }) as unknown as typeof fetch,
      },
    );
    expect(negRes).toEqual({ verifiedCount: 0, liveCount: 0, lostCount: 0 });
    expect(broadened).toBe(false);
  });

  test('guards verify write-back with eligible status inArray + returning(), skipping legacy sync and ops_issues on concurrent rejection', async () => {
    const h = createVerifyHarness(
      {
        id: 46,
        orgId: 'org-1',
        siteId: 130,
        placementKey: 'directory:saashub.com',
        kind: 'directory',
        sourceDomain: 'saashub.com',
        title: 'SaaSHub',
        listingUrl: 'https://www.saashub.com/exampleloop',
        targetUrls: ['https://loop.example.com'],
        status: 'submitted',
        linkRel: 'unknown',
        directoryId: 10,
        consecutiveVerifyMisses: 0,
      },
      // Simulate concurrent transition to rejected -> guarded UPDATE matches 0 rows.
      { returningRows: [] },
    );

    const res = await verifySiteAuthorityPlacementsLiveWithDb(h.fakeDb, 'org-1', 130, {
      lookup: publicLookup,
      upsertIssueFn: h.upsertIssueFn,
      resolveIssueFn: h.resolveIssueFn,
      fetchImpl: (async () =>
        new Response('<a href="https://loop.example.com">Visit</a>', {
          status: 200,
        })) as unknown as typeof fetch,
    });

    // Guarded UPDATE must check eligible status IN (...), NOT just status != 'rejected'.
    expect(h.updateWheres).toHaveLength(1);
    expect(h.updateWheres[0]?.toLowerCase()).toContain('"status" in (');
    // Zero rows updated -> must NOT touch site_directory_submissions, ops_issues, or counters.
    expect(h.updates).toHaveLength(1);
    expect(h.upsertedIssues).toHaveLength(0);
    expect(h.resolvedFingerprints).toHaveLength(0);
    expect(res).toEqual({ verifiedCount: 0, liveCount: 0, lostCount: 0 });

    // Verify site-wide run also idempotently materialized legacy-only submissions before selecting.
    expect(h.executedSqls).toHaveLength(1);
    expect(h.executedSqls[0]).toContain('INSERT INTO site_authority_placements');
    expect(h.executedSqls[0]).toContain('FROM site_directory_submissions');
    expect(h.executedSqls[0]).toContain('ON CONFLICT (site_id, placement_key) DO NOTHING');
  });

  test('stamps live_at via COALESCE(live_at, now) on first live transition and preserves it on repeated re-verify', async () => {
    const week2 = new Date('2026-12-20T12:00:00.000Z');
    const h = createVerifyHarness({
      id: 47,
      orgId: 'org-1',
      siteId: 130,
      placementKey: 'directory:betalist.com',
      kind: 'directory',
      sourceDomain: 'betalist.com',
      title: 'BetaList',
      listingUrl: 'https://betalist.com/startups/exampleloop',
      targetUrls: ['https://loop.example.com'],
      status: 'submitted',
      linkRel: 'unknown',
      directoryId: null,
      consecutiveVerifyMisses: 0,
      submittedAt: new Date('2026-12-10T00:00:00.000Z'),
      liveAt: null,
    });

    const res = await verifySiteAuthorityPlacementsLiveWithDb(h.fakeDb, 'org-1', 130, {
      lookup: publicLookup,
      upsertIssueFn: h.upsertIssueFn,
      resolveIssueFn: h.resolveIssueFn,
      now: week2,
      fetchImpl: (async () =>
        new Response('<a href="https://loop.example.com">Visit</a>', {
          status: 200,
        })) as unknown as typeof fetch,
    });

    expect(res).toEqual({ verifiedCount: 1, liveCount: 1, lostCount: 0 });
    expect(h.updates).toHaveLength(1);
    const liveAtSql = sqlToString(h.updates[0]?.liveAt as SQL);
    expect(liveAtSql).toContain('COALESCE("site_authority_placements"."live_at"');

    // Direct materialization helper emits idempotent SQL including live_at for legacy live rows.
    const materializedSqls: string[] = [];
    await materializeLegacyDirectorySubmissionsForSite(
      {
        execute: async (q: SQL) => {
          materializedSqls.push(sqlToString(q));
          return [];
        },
      } as unknown as DBOrTx,
      'org-1',
      130,
      'loop.example.com',
    );
    expect(materializedSqls).toHaveLength(1);
    expect(materializedSqls[0]).toContain('ON CONFLICT (site_id, placement_key) DO NOTHING');
    expect(materializedSqls[0]).toContain('live_at');
  });

  test('propagates AbortSignal cleanly on site verify timeout and stops remaining queued probes', async () => {
    const seenSignals: AbortSignal[] = [];
    let selectCall = 0;
    const rows = [
      {
        id: 1,
        orgId: 'org-1',
        siteId: 130,
        placementKey: 'directory:slow1.example',
        kind: 'directory',
        sourceDomain: 'slow1.example',
        title: 'Slow 1',
        listingUrl: 'https://slow1.example/app',
        targetUrls: ['https://loop.example.com'],
        status: 'live',
        linkRel: 'dofollow',
        directoryId: null,
        consecutiveVerifyMisses: 0,
      },
      {
        id: 2,
        orgId: 'org-1',
        siteId: 130,
        placementKey: 'directory:slow2.example',
        kind: 'directory',
        sourceDomain: 'slow2.example',
        title: 'Slow 2',
        listingUrl: 'https://slow2.example/app',
        targetUrls: ['https://loop.example.com'],
        status: 'live',
        linkRel: 'dofollow',
        directoryId: null,
        consecutiveVerifyMisses: 0,
      },
    ];
    let updateCount = 0;
    const fakeDb = {
      execute: async () => [],
      select: () => {
        selectCall += 1;
        if (selectCall === 1) return makeSelectChain([{ siteId: 130, orgId: 'org-1' }]);
        if (selectCall === 2) return makeSelectChain([{ id: 130, domain: 'loop.example.com' }]);
        return makeSelectChain(rows);
      },
      update: () => ({
        set: () => {
          updateCount += 1;
          return {
            where: () => ({
              returning: () => Promise.resolve([]),
            }),
          };
        },
      }),
    } as unknown as DBOrTx;

    const scheduled = await runScheduledAuthorityPlacementsVerify(fakeDb, {
      siteDelayMs: 0,
      siteTimeoutMs: 60,
      lookup: publicLookup,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        if (init?.signal) seenSignals.push(init.signal);
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }) as unknown as typeof fetch,
    });

    expect(scheduled.sitesChecked).toBe(1);
    expect(scheduled.sitesFailed).toBe(1);
    expect(seenSignals.length).toBeGreaterThan(0);
    expect(seenSignals.every((s) => s.aborted)).toBe(true);
    expect(updateCount).toBe(0);
  });
});

describe('Authority v2 — read-only GET, catalog precedence, snapshot indexing & ROI', () => {
  test('listSiteAuthorityPlacements performs zero Postgres writes, enriches ROI/snapshot, and honors catalog columns', async () => {
    const execSqls: string[] = [];
    let selectIdx = 0;
    const now = new Date('2026-12-25T00:00:00.000Z');
    const older = new Date('2026-12-20T00:00:00.000Z');
    const newer = new Date('2026-12-26T00:00:00.000Z');

    const storedPlacements = [
      {
        id: 1,
        orgId: 'org-1',
        siteId: 6,
        placementKey: 'directory:saashub.com',
        kind: 'directory',
        sourceDomain: 'saashub.com',
        title: 'SaaSHub',
        listingUrl: 'https://www.saashub.com/exampleapp-alternatives',
        targetUrls: ['https://partner.example.com'],
        status: 'live',
        linkRel: 'dofollow',
        directoryId: 10,
        utmCampaignId: 100,
        costCents: 0,
        badgeRequired: false,
        followUpAt: null,
        ownerChannel: 'email',
        inboxThreadId: 2076,
        lastVerifyStatus: 'verified',
        lastVerifyHttpCode: 200,
        consecutiveVerifyMisses: 0,
        notes: 'Verified no-badge dofollow',
        submittedAt: older,
        verifiedAt: now,
        createdAt: older,
        updatedAt: now,
      },
      {
        id: 2,
        orgId: 'org-1',
        siteId: 6,
        placementKey: 'directory:toolverto.com',
        kind: 'directory',
        sourceDomain: 'toolverto.com',
        title: 'Toolverto',
        listingUrl: 'https://toolverto.com/tool/exampleapp',
        targetUrls: ['https://partner.example.com'],
        status: 'lost',
        linkRel: 'dofollow',
        directoryId: 11,
        utmCampaignId: null,
        costCents: 1900,
        badgeRequired: true,
        followUpAt: newer,
        ownerChannel: 'agent',
        inboxThreadId: null,
        lastVerifyStatus: 'http_error',
        lastVerifyHttpCode: 404,
        consecutiveVerifyMisses: 2,
        notes: null,
        submittedAt: older,
        verifiedAt: now,
        createdAt: older,
        updatedAt: now,
      },
    ];

    const catalogDirs = [
      {
        id: 10,
        slug: 'saashub',
        name: 'SaaSHub',
        homepageUrl: 'https://www.saashub.com',
        submissionUrl: 'https://www.saashub.com/submit',
        category: 'Directory',
        kind: 'directory',
        defaultCostCents: 0,
        badgeRequired: false,
        expectedLinkRel: 'dofollow',
        drEstimate: 72,
        curatedSlug: null,
        source: 'manual',
        isActive: true,
        notes: null,
        createdAt: older,
        updatedAt: older,
      },
      {
        id: 11,
        slug: 'toolverto',
        name: 'Toolverto',
        homepageUrl: 'https://toolverto.com',
        submissionUrl: 'https://toolverto.com/submit',
        category: 'AI Directory',
        kind: 'directory',
        defaultCostCents: 0,
        badgeRequired: false,
        expectedLinkRel: 'dofollow',
        drEstimate: 45,
        curatedSlug: null,
        source: 'manual',
        isActive: true,
        notes: null,
        createdAt: older,
        updatedAt: older,
      },
      {
        id: 12,
        slug: 'betalist',
        name: 'BetaList',
        homepageUrl: 'https://betalist.com',
        submissionUrl: 'https://betalist.com/submit',
        category: 'Launchpad',
        kind: 'directory',
        defaultCostCents: 12900,
        badgeRequired: false,
        expectedLinkRel: 'dofollow',
        drEstimate: 75,
        curatedSlug: null,
        source: 'manual',
        isActive: true,
        notes: null,
        createdAt: older,
        updatedAt: older,
      },
    ];

    // Legacy submission trying to say 'submitted' after verifiedAt on a 'lost' placement must NOT collapse 'lost -> submitted'.
    const legacySubs = [
      {
        submission: {
          id: 500,
          siteId: 6,
          directoryId: 11,
          status: 'submitted',
          submittedAt: older,
          listingUrl: 'https://toolverto.com/tool/exampleapp',
          utmCampaignId: null,
          notes: null,
          createdAt: older,
          updatedAt: newer,
        },
        directory: catalogDirs[1]!,
      },
    ];

    const fakeScope = {
      orgId: 'org-1',
      assertSiteInOrg: async () => undefined,
      lockSiteInOrg: async () => {
        throw new Error('GET must not lock');
      },
      exec: async (query: SQL) => {
        const sqlStr = sqlToString(query);
        execSqls.push(sqlStr);
        if (sqlStr.includes('FROM sessions')) {
          return [
            {
              ref_domain: 'saashub.com',
              utm_source: 'saashub',
              utm_medium: 'directory',
              utm_campaign: '',
              sessions: 14,
            },
          ];
        }
        if (sqlStr.includes('FROM stripe_charges')) {
          return [
            {
              ref_domain: 'saashub.com',
              utm_source: 'saashub',
              utm_medium: 'directory',
              utm_campaign: '',
              conversions: 2,
              revenue_cents: 5800,
            },
          ];
        }
        return [];
      },
      db: {
        select: () => {
          selectIdx += 1;
          if (selectIdx === 1) return makeSelectChain([{ id: 6, domain: 'partner.example.com' }]);
          if (selectIdx === 2) return makeSelectChain(storedPlacements);
          if (selectIdx === 3) return makeSelectChain(legacySubs);
          if (selectIdx === 4) {
            return makeSelectChain([
              {
                summary: {
                  topReferringDomains: [{ domain: 'www.saashub.com', backlinks: 3, rank: 72 }],
                },
              },
            ]);
          }
          if (selectIdx === 5) return makeSelectChain(catalogDirs);
          if (selectIdx === 6) {
            return makeSelectChain([
              { id: 100, utmSource: 'saashub', utmMedium: 'directory', utmCampaign: null },
            ]);
          }
          return makeSelectChain([]);
        },
        transaction: () => {
          throw new Error('GET listSiteAuthorityPlacements must NEVER open a write transaction');
        },
        insert: () => {
          throw new Error('GET listSiteAuthorityPlacements must NEVER insert');
        },
        update: () => {
          throw new Error('GET listSiteAuthorityPlacements must NEVER update');
        },
        delete: () => {
          throw new Error('GET listSiteAuthorityPlacements must NEVER delete');
        },
      },
    } as unknown as TenantScope;

    const overview = await listSiteAuthorityPlacements(fakeScope, 6);
    expect(overview.siteDomain).toBe('partner.example.com');

    const saashub = overview.placements.find((p) => p.sourceDomain === 'saashub.com');
    expect(saashub).toMatchObject({
      status: 'live',
      linkRel: 'dofollow',
      costCents: 0,
      badgeRequired: false,
      ownerChannel: 'email',
      inboxThreadId: 2076,
      lastVerifyStatus: 'verified',
      lastVerifyHttpCode: 200,
      consecutiveVerifyMisses: 0,
      indexedInSnapshot: true,
      referralSessions28d: 14,
      conversions28d: 2,
      revenueCents28d: 5800,
    });

    const toolverto = overview.placements.find((p) => p.sourceDomain === 'toolverto.com');
    expect(toolverto?.status).toBe('lost');
    expect(toolverto?.indexedInSnapshot).toBe(false);

    const betalistUnclaimed = overview.unclaimedChannels.find(
      (c) => c.sourceDomain === 'betalist.com',
    );
    expect(betalistUnclaimed).toMatchObject({
      kind: 'directory',
      expectedLinkRel: 'dofollow',
      defaultCostCents: 12900,
      badgeRequired: false,
      drEstimate: 75,
    });

    // Verify stripe_charges ROI query enforces tenant org_id join.
    const chargeSql = execSqls.find((s) => s.includes('FROM stripe_charges'));
    expect(chargeSql).toBeDefined();
    expect(chargeSql).toContain('INNER JOIN sites s');
    expect(chargeSql).toContain('s.org_id =');

    expect(overview.summary).toMatchObject({
      total: 2,
      live: 1,
      dofollowLive: 1,
      lost: 1,
      referralSessions28d: 14,
      conversions28d: 2,
      revenueCents28d: 5800,
    });
  });

  test('extractIndexedSnapshotDomains handles object and string entries with www normalization', () => {
    const domains = extractIndexedSnapshotDomains({
      topReferringDomains: [
        { domain: 'www.SaaSHub.com', backlinks: 2, rank: 70 },
        'https://www.BetaList.com/startups/x',
      ],
    });
    expect(domains.has('saashub.com')).toBe(true);
    expect(domains.has('betalist.com')).toBe(true);
  });

  test('share-link mode strips internal notes & inboxThreadId, gates revenue/conversions/cost, and emits id=null for legacy-only rows', async () => {
    const now = new Date('2026-12-25T00:00:00.000Z');
    const makeScope = () => {
      const execSqls: string[] = [];
      let selectIdx = 0;
      const scope = {
        orgId: 'org-1',
        assertSiteInOrg: async () => undefined,
        exec: async (query: SQL) => {
          const sqlStr = sqlToString(query);
          execSqls.push(sqlStr);
          if (sqlStr.includes('FROM sessions')) {
            return [
              {
                ref_domain: 'saashub.com',
                utm_source: 'saashub',
                utm_medium: 'directory',
                utm_campaign: '',
                sessions: 10,
              },
            ];
          }
          if (sqlStr.includes('FROM stripe_charges')) {
            return [
              {
                ref_domain: 'saashub.com',
                utm_source: 'saashub',
                utm_medium: 'directory',
                utm_campaign: '',
                conversions: 3,
                revenue_cents: 9900,
              },
            ];
          }
          return [];
        },
        db: {
          select: () => {
            selectIdx += 1;
            if (selectIdx === 1) return makeSelectChain([{ id: 6, domain: 'partner.example.com' }]);
            if (selectIdx === 2) {
              return makeSelectChain([
                {
                  id: 1,
                  orgId: 'org-1',
                  siteId: 6,
                  placementKey: 'directory:saashub.com',
                  kind: 'directory',
                  sourceDomain: 'saashub.com',
                  title: 'SaaSHub',
                  listingUrl: 'https://www.saashub.com/exampleapp',
                  targetUrls: ['https://partner.example.com'],
                  status: 'live',
                  linkRel: 'dofollow',
                  directoryId: 10,
                  utmCampaignId: null,
                  costCents: 4900,
                  badgeRequired: false,
                  followUpAt: null,
                  ownerChannel: 'email',
                  inboxThreadId: 901,
                  lastVerifyStatus: 'verified',
                  lastVerifyHttpCode: 200,
                  consecutiveVerifyMisses: 0,
                  notes: 'Internal note with secret workflow context',
                  submittedAt: now,
                  verifiedAt: now,
                  createdAt: now,
                  updatedAt: now,
                },
              ]);
            }
            if (selectIdx === 3) {
              return makeSelectChain([
                {
                  submission: {
                    id: 777,
                    siteId: 6,
                    directoryId: 15,
                    status: 'live',
                    submittedAt: now,
                    listingUrl: 'https://poweredbyai.app/exampleapp',
                    utmCampaignId: null,
                    notes: 'Legacy secret note',
                    createdAt: now,
                    updatedAt: now,
                  },
                  directory: {
                    id: 15,
                    slug: 'poweredbyai',
                    name: 'PoweredByAI',
                    homepageUrl: 'https://poweredbyai.app',
                    submissionUrl: 'https://poweredbyai.app/submit',
                    category: 'Directory',
                    kind: 'directory',
                    defaultCostCents: null,
                    badgeRequired: false,
                    expectedLinkRel: 'dofollow',
                    drEstimate: 50,
                    isActive: true,
                  },
                },
              ]);
            }
            if (selectIdx === 4) return makeSelectChain([]);
            if (selectIdx === 5) return makeSelectChain([]);
            return makeSelectChain([]);
          },
        },
      } as unknown as TenantScope;
      return { scope, execSqls };
    };

    // Authority-only share link (no 'revenue' permission)
    const authorityOnly = makeScope();
    const resAuthOnly = await listSiteAuthorityPlacements(authorityOnly.scope, 6, {
      readOnly: true,
      shareLink: true,
      includeSiblingChannels: false,
      includeRevenue: false,
      includeInternalNotes: false,
    });
    expect(authorityOnly.execSqls.some((s) => s.includes('FROM stripe_charges'))).toBe(false);
    const saashubAuthOnly = resAuthOnly.placements.find((p) => p.sourceDomain === 'saashub.com');
    expect(saashubAuthOnly).toMatchObject({
      id: 1,
      notes: null,
      inboxThreadId: null,
      costCents: null,
      referralSessions28d: 10,
      conversions28d: 0,
      revenueCents28d: 0,
    });
    expect(resAuthOnly.summary).toMatchObject({
      referralSessions28d: 10,
      conversions28d: 0,
      revenueCents28d: 0,
    });
    // Legacy-only submission must have id: null (never negative virtual ID like -777).
    const legacyRow = resAuthOnly.placements.find((p) => p.sourceDomain === 'poweredbyai.app');
    expect(legacyRow?.id).toBeNull();
    expect(legacyRow?.notes).toBeNull();

    // Share link granting BOTH 'authority' and 'revenue' still strips internal notes & inboxThreadId.
    const withRev = makeScope();
    const resWithRev = await listSiteAuthorityPlacements(withRev.scope, 6, {
      readOnly: true,
      shareLink: true,
      includeSiblingChannels: false,
      includeRevenue: true,
      includeInternalNotes: false,
    });
    expect(withRev.execSqls.some((s) => s.includes('FROM stripe_charges'))).toBe(true);
    const saashubWithRev = resWithRev.placements.find((p) => p.sourceDomain === 'saashub.com');
    expect(saashubWithRev).toMatchObject({
      notes: null,
      inboxThreadId: null,
      costCents: 4900,
      conversions28d: 3,
      revenueCents28d: 9900,
    });
    expect(resWithRev.summary).toMatchObject({
      conversions28d: 3,
      revenueCents28d: 9900,
    });
  });

  test('retireSiteAuthorityPlacements also retires legacy-only site_directory_submissions rows', async () => {
    const deletedTables: string[] = [];
    let selectStep = 0;
    const txStub = {
      select: () => {
        selectStep += 1;
        if (selectStep === 1) return makeSelectChain([{ id: 6, domain: 'partner.example.com' }]);
        // Legacy submissions lookup for directory:poweredbyai.app
        return makeSelectChain([
          { directoryId: 15, homepageUrl: 'https://poweredbyai.app' },
          { directoryId: 16, homepageUrl: 'https://other.example' },
        ]);
      },
      selectDistinct: () => makeSelectChain([]),
      delete: (table: { [key: symbol]: unknown }) => {
        deletedTables.push(String(table));
        return {
          where: () => ({
            returning: () => Promise.resolve([]),
            then: (onFulfilled: (v: unknown[]) => unknown) => Promise.resolve([]).then(onFulfilled),
          }),
        };
      },
    };

    const fakeScope = {
      orgId: 'org-1',
      assertSiteInOrg: async () => undefined,
      db: {
        transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(txStub),
      },
    } as unknown as TenantScope;

    const retired = await retireSiteAuthorityPlacements(fakeScope, 6, [
      'directory:poweredbyai.app',
    ]);
    expect(retired).toEqual({
      retiredCount: 1,
      retiredKeys: ['directory:poweredbyai.app'],
    });
    expect(deletedTables).toHaveLength(2);
  });
});

describe('Authority v2 — campaign-scoped referral & revenue dedup on shared domains', () => {
  test('prefers utmCampaignId on shared source_domain (github.com) with zero double-counting', () => {
    const campaignsById = new Map([
      [
        101,
        { id: 101, utmSource: 'github', utmMedium: 'readme', utmCampaign: 'exampleapp-examples' },
      ],
      [102, { id: 102, utmSource: 'github', utmMedium: 'pr', utmCampaign: 'awesome-ai' }],
    ]);

    const result = computePlacementAttributionMetrics({
      placements: [
        { id: 1, sourceDomain: 'github.com', utmCampaignId: 101, directorySlug: null },
        { id: 2, sourceDomain: 'github.com', utmCampaignId: 102, directorySlug: null },
        { id: 3, sourceDomain: 'github.com', utmCampaignId: null, directorySlug: null },
        { id: 4, sourceDomain: 'github.com', utmCampaignId: null, directorySlug: null },
      ],
      campaignsById,
      sessionBuckets: [
        {
          refDomain: 'github.com',
          utmSource: 'github',
          utmMedium: 'readme',
          utmCampaign: 'exampleapp-examples',
          sessions: 12,
        },
        {
          refDomain: 'github.com',
          utmSource: 'github',
          utmMedium: 'pr',
          utmCampaign: 'awesome-ai',
          sessions: 7,
        },
        {
          refDomain: 'github.com',
          utmSource: '',
          utmMedium: '',
          utmCampaign: '',
          sessions: 20,
        },
      ],
      conversionBuckets: [
        {
          refDomain: 'github.com',
          utmSource: 'github',
          utmMedium: 'readme',
          utmCampaign: 'exampleapp-examples',
          conversions: 2,
          revenueCents: 4000,
        },
        {
          refDomain: 'github.com',
          utmSource: '',
          utmMedium: '',
          utmCampaign: '',
          conversions: 1,
          revenueCents: 1900,
        },
      ],
    });

    expect(result.byPlacementId.get(1)).toEqual({
      referralSessions28d: 12,
      conversions28d: 2,
      revenueCents28d: 4000,
    });
    expect(result.byPlacementId.get(2)).toEqual({
      referralSessions28d: 7,
      conversions28d: 0,
      revenueCents28d: 0,
    });
    // First uncampaigned placement receives residual uncampaigned github.com traffic only.
    expect(result.byPlacementId.get(3)).toEqual({
      referralSessions28d: 20,
      conversions28d: 1,
      revenueCents28d: 1900,
    });
    // Second uncampaigned placement receives 0 to prevent double-counting.
    expect(result.byPlacementId.get(4)).toEqual({
      referralSessions28d: 0,
      conversions28d: 0,
      revenueCents28d: 0,
    });
    expect(result.totals).toEqual({
      referralSessions28d: 39,
      conversions28d: 3,
      revenueCents28d: 5900,
    });
  });

  test('never double-counts when placements share a utmCampaignId or have overlapping UTM/domain patterns', () => {
    const campaignsById = new Map([
      [201, { id: 201, utmSource: 'github', utmMedium: null, utmCampaign: null }],
      [202, { id: 202, utmSource: 'github', utmMedium: 'readme', utmCampaign: 'launch' }],
    ]);

    const result = computePlacementAttributionMetrics({
      placements: [
        // Broad campaign and specific campaign on shared domain + duplicate campaign on another placement
        { id: 1, sourceDomain: 'github.com', utmCampaignId: 201, directorySlug: null },
        { id: 2, sourceDomain: 'github.com', utmCampaignId: 202, directorySlug: null },
        { id: 3, sourceDomain: 'dev.to', utmCampaignId: 202, directorySlug: null },
        { id: 4, sourceDomain: 'saashub.com', utmCampaignId: null, directorySlug: 'saashub' },
        { id: 5, sourceDomain: 'medium.com', utmCampaignId: null, directorySlug: null },
      ],
      campaignsById,
      sessionBuckets: [
        // Matches both campaign 201 and 202; specific campaign 202 on matching refDomain github.com (id 2) must win uniquely.
        {
          refDomain: 'github.com',
          utmSource: 'github',
          utmMedium: 'readme',
          utmCampaign: 'launch',
          sessions: 10,
        },
        // Matches only broad campaign 201 (id 1).
        {
          refDomain: 'github.com',
          utmSource: 'github',
          utmMedium: 'other',
          utmCampaign: '',
          sessions: 5,
        },
        // Cross-domain overlap: refDomain medium.com AND utmSource saashub -> attributed to exactly one placement.
        {
          refDomain: 'medium.com',
          utmSource: 'saashub',
          utmMedium: '',
          utmCampaign: '',
          sessions: 8,
        },
      ],
      conversionBuckets: [
        {
          refDomain: 'github.com',
          utmSource: 'github',
          utmMedium: 'readme',
          utmCampaign: 'launch',
          conversions: 2,
          revenueCents: 6000,
        },
        {
          refDomain: 'medium.com',
          utmSource: 'saashub',
          utmMedium: '',
          utmCampaign: '',
          conversions: 1,
          revenueCents: 2500,
        },
      ],
    });

    expect(result.byPlacementId.get(1)).toEqual({
      referralSessions28d: 5,
      conversions28d: 0,
      revenueCents28d: 0,
    });
    expect(result.byPlacementId.get(2)).toEqual({
      referralSessions28d: 10,
      conversions28d: 2,
      revenueCents28d: 6000,
    });
    // Placement 3 shares campaign 202 with placement 2; must NOT double-count.
    expect(result.byPlacementId.get(3)).toEqual({
      referralSessions28d: 0,
      conversions28d: 0,
      revenueCents28d: 0,
    });

    const sumSessions = [...result.byPlacementId.values()].reduce(
      (acc, v) => acc + v.referralSessions28d,
      0,
    );
    const sumConvs = [...result.byPlacementId.values()].reduce(
      (acc, v) => acc + v.conversions28d,
      0,
    );
    const sumRev = [...result.byPlacementId.values()].reduce(
      (acc, v) => acc + v.revenueCents28d,
      0,
    );
    expect(sumSessions).toBe(result.totals.referralSessions28d);
    expect(sumConvs).toBe(result.totals.conversions28d);
    expect(sumRev).toBe(result.totals.revenueCents28d);
    expect(result.totals).toEqual({
      referralSessions28d: 23,
      conversions28d: 3,
      revenueCents28d: 8500,
    });
  });
});

describe('Authority v2 — auto ensureDirectoryCampaign on directory upsert', () => {
  test('auto-calls ensureDirectoryCampaign for kind=directory when utmCampaignId is omitted', async () => {
    const campaignCalls: Array<{ siteId: number; dir: { slug: string; name: string } }> = [];
    const insertedValues: Array<Record<string, unknown>> = [];

    const txStub = {
      select: () => makeSelectChain([{ id: 6, domain: 'partner.example.com' }]),
      insert: () => ({
        values: (v: Record<string, unknown>) => {
          insertedValues.push(v);
          return {
            onConflictDoUpdate: () => ({
              returning: () => Promise.resolve([{ id: 99 }]),
            }),
          };
        },
      }),
    };

    const fakeScope = {
      orgId: 'org-1',
      assertSiteInOrg: async () => undefined,
      db: {
        select: () =>
          makeSelectChain([
            {
              id: 10,
              slug: 'saashub',
              name: 'SaaSHub',
              homepageUrl: 'https://www.saashub.com',
              badgeRequired: false,
            },
          ]),
        transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(txStub),
      },
    } as unknown as TenantScope;

    const result = await upsertSiteAuthorityPlacements(
      fakeScope,
      6,
      [
        {
          kind: 'directory',
          sourceDomain: 'saashub.com',
          title: 'SaaSHub',
          status: 'submitted',
        },
        {
          kind: 'article',
          sourceDomain: 'dev.to',
          title: 'Launch post',
          status: 'submitted',
        },
      ],
      {
        ensureDirectoryCampaignFn: async (siteId, dir) => {
          campaignCalls.push({ siteId, dir });
          return 777;
        },
      },
    );

    expect(result.upsertedCount).toBe(2);
    expect(campaignCalls).toEqual([{ siteId: 6, dir: { slug: 'saashub', name: 'SaaSHub' } }]);
    expect(insertedValues[0]).toMatchObject({
      kind: 'directory',
      utmCampaignId: 777,
    });
    expect(insertedValues[2]).toMatchObject({
      kind: 'article',
      utmCampaignId: null,
    });
  });
});

describe('Authority v2 — inbound email contract helpers', () => {
  test('findActivePlacementsBySenderDomain matches subdomain, replyTo, and Stripe receipt text while ignoring webmail', async () => {
    const activeRows = [
      {
        id: 1,
        orgId: 'org-1',
        siteId: 130,
        placementKey: 'directory:saashub.com',
        kind: 'directory',
        sourceDomain: 'saashub.com',
        title: 'SaaSHub',
        listingUrl: null,
        status: 'submitted',
        linkRel: 'unknown',
        costCents: null,
        inboxThreadId: null,
        notes: null,
      },
      {
        id: 2,
        orgId: 'org-1',
        siteId: 130,
        placementKey: 'directory:betalist.com',
        kind: 'directory',
        sourceDomain: 'betalist.com',
        title: 'BetaList',
        listingUrl: null,
        status: 'submitted',
        linkRel: 'unknown',
        costCents: null,
        inboxThreadId: null,
        notes: null,
      },
    ];

    const fakeDb = {
      select: () => makeSelectChain(activeRows),
    } as unknown as DBOrTx;

    const subMatch = await findActivePlacementsBySenderDomain(fakeDb, {
      orgId: 'org-1',
      siteId: 130,
      senderDomain: 'mail.saashub.com',
    });
    expect(subMatch.map((m) => [m.sourceDomain, m.matchedBy])).toEqual([
      ['saashub.com', 'sender_domain'],
    ]);

    const stripeReceiptMatch = await findActivePlacementsBySenderDomain(fakeDb, {
      orgId: 'org-1',
      siteId: 130,
      senderDomain: 'stripe.com',
      receiptText: 'Your receipt from BetaList — Amount paid $129.00',
    });
    expect(stripeReceiptMatch.map((m) => [m.sourceDomain, m.matchedBy])).toEqual([
      ['betalist.com', 'text_mention'],
    ]);

    const webmailNoMatch = await findActivePlacementsBySenderDomain(fakeDb, {
      orgId: 'org-1',
      siteId: 130,
      senderDomain: 'gmail.com',
    });
    expect(webmailNoMatch).toHaveLength(0);
  });

  test('applyInboundPlacementTransition guards live status, validates candidate URL, and atomically updates costCents only when IS NULL', async () => {
    const updates: Array<{ payload: Record<string, unknown>; whereSql: string }> = [];
    const existingRow = {
      id: 10,
      orgId: 'org-1',
      siteId: 130,
      placementKey: 'directory:betalist.com',
      kind: 'directory',
      sourceDomain: 'betalist.com',
      title: 'BetaList',
      listingUrl: null,
      status: 'submitted',
      linkRel: 'unknown',
      directoryId: null,
      costCents: 12900,
      inboxThreadId: null,
      notes: 'Initial note',
    };

    const fakeDb = {
      select: () => makeSelectChain([existingRow]),
      update: () => ({
        set: (payload: Record<string, unknown>) => ({
          where: (whereExpr: SQL) => {
            updates.push({ payload, whereSql: sqlToString(whereExpr) });
            return {
              returning: () => Promise.resolve([{ ...existingRow, ...payload }]),
            };
          },
        }),
      }),
    } as unknown as DBOrTx;

    const res = await applyInboundPlacementTransition(fakeDb, {
      orgId: 'org-1',
      siteId: 130,
      placementId: 10,
      inboxThreadId: 2099,
      nextStatus: 'needs_verification',
      candidateListingUrl: 'https://127.0.0.1/evil',
      appendNote: 'Verification email received in thread #2099',
      costCentsIfUnset: 9900,
    });

    expect(res.updated).toBe(true);
    expect(updates).toHaveLength(1);
    expect(updates[0]?.payload).toMatchObject({
      status: 'needs_verification',
      listingUrl: null, // SSRF URL rejected safely
      inboxThreadId: 2099,
      notes: 'Initial note\nVerification email received in thread #2099',
    });
    expect(updates[0]?.payload).not.toHaveProperty('costCents');
    expect(res.placement?.costCents).toBe(12900);

    // When cost_cents is currently NULL, cost update MUST include `cost_cents is null` in WHERE.
    const unsetUpdates: Array<{ payload: Record<string, unknown>; whereSql: string }> = [];
    const unsetRow = { ...existingRow, costCents: null as number | null };
    const unsetDb = {
      select: () => makeSelectChain([unsetRow]),
      update: () => ({
        set: (payload: Record<string, unknown>) => ({
          where: (whereExpr: SQL) => {
            unsetUpdates.push({ payload, whereSql: sqlToString(whereExpr) });
            return {
              returning: () => Promise.resolve([{ ...unsetRow, ...payload }]),
            };
          },
        }),
      }),
    } as unknown as DBOrTx;

    const resUnset = await applyInboundPlacementTransition(unsetDb, {
      orgId: 'org-1',
      siteId: 130,
      placementId: 10,
      inboxThreadId: 2100,
      costCentsIfUnset: 1900,
    });
    expect(resUnset.updated).toBe(true);
    expect(resUnset.placement?.costCents).toBe(1900);
    expect(unsetUpdates).toHaveLength(2);
    expect(unsetUpdates[0]?.payload).not.toHaveProperty('costCents');
    expect(unsetUpdates[1]?.payload).toMatchObject({ costCents: 1900 });
    expect(unsetUpdates[1]?.whereSql.toLowerCase()).toContain('"cost_cents" is null');
  });
});

describe('Authority v2 — JSON API responses and JS-rendered SPA shell protection', () => {
  test('isJsonContentType recognizes standard and vendor JSON media types only', () => {
    expect(isJsonContentType('application/json')).toBe(true);
    expect(isJsonContentType('application/json; charset=utf-8')).toBe(true);
    expect(isJsonContentType('application/vnd.mcp+json; charset=utf-8')).toBe(true);
    expect(isJsonContentType('text/json')).toBe(true);
    expect(isJsonContentType('text/html; charset=utf-8')).toBe(false);
    expect(isJsonContentType(null)).toBe(false);
  });

  test('verifyPlacementJsonLinks matches registry URLs and handles invalid/deep JSON safely', () => {
    const registryJson = JSON.stringify({
      server: {
        name: 'app.exampleloop/mcp',
        websiteUrl: 'https://loop.example.com/mcp',
        description: 'Visit https://loop.example.com.',
      },
    });
    const jsonResult = verifyPlacementJsonLinks({
      body: registryJson,
      siteDomain: 'loop.example.com',
      targetUrls: ['https://loop.example.com/mcp'],
      currentLinkRel: 'unknown',
    });
    expect(jsonResult.matched).toBe(true);
    expect(jsonResult.linkRel).toBe('unknown');
    expect(jsonResult.incomplete).toBe(false);
    expect([...jsonResult.matchedUrls].sort()).toEqual([
      'https://loop.example.com/',
      'https://loop.example.com/mcp',
    ]);

    expect(
      verifyPlacementJsonLinks({
        body: JSON.stringify({ server: { websiteUrl: 'https://other.example/mcp' } }),
        siteDomain: 'loop.example.com',
        targetUrls: ['https://loop.example.com/mcp'],
        currentLinkRel: 'dofollow',
      }),
    ).toEqual({ matched: false, matchedUrls: [], linkRel: 'dofollow', incomplete: false });

    expect(
      verifyPlacementJsonLinks({
        body: '{not-valid-json',
        siteDomain: 'loop.example.com',
        targetUrls: ['https://loop.example.com'],
        currentLinkRel: 'nofollow',
      }),
    ).toEqual({ matched: false, matchedUrls: [], linkRel: 'nofollow', incomplete: true });

    let deep: unknown = { websiteUrl: 'https://loop.example.com/mcp' };
    for (let i = 0; i < 30; i += 1) {
      deep = { next: deep };
    }
    expect(
      verifyPlacementJsonLinks({
        body: JSON.stringify(deep),
        siteDomain: 'loop.example.com',
        targetUrls: ['https://loop.example.com/mcp'],
        currentLinkRel: 'unknown',
      }),
    ).toMatchObject({ matched: false, incomplete: true });

    const bigArr: Array<number | string> = [
      'https://loop.example.com/mcp',
      ...Array.from({ length: 5005 }, () => 1),
    ];
    expect(
      verifyPlacementJsonLinks({
        body: JSON.stringify(bigArr),
        siteDomain: 'loop.example.com',
        targetUrls: ['https://loop.example.com/mcp'],
        currentLinkRel: 'dofollow',
      }),
    ).toMatchObject({ matched: false, incomplete: true });
  });

  test('isJsRenderedSpaShell detects known SPA hosts, noscript gates, and empty shells conservatively', () => {
    expect(
      isJsRenderedSpaShell(
        '<html><body>Notion</body></html>',
        'https://automatic-wholesaler-15e.notion.site/ai-video-api-benchmark-2026',
      ),
    ).toBe(true);
    expect(
      isJsRenderedSpaShell(
        '<html><body>Postman</body></html>',
        'https://www.postman.com/dikese411980-6526569/exampleapp/overview',
      ),
    ).toBe(true);
    expect(
      isJsRenderedSpaShell(
        '<html><body>Comfy</body></html>',
        'https://registry.comfy.org/nodes/comfyui-exampleapp',
      ),
    ).toBe(true);
    expect(
      isJsRenderedSpaShell(
        '<html><body>Space</body></html>',
        'https://huggingface.co/spaces/exampleapp-ai/seedance-seedream-api-playground',
      ),
    ).toBe(true);
    expect(
      isJsRenderedSpaShell(
        '<html><noscript>Please enable JavaScript to continue.</noscript><body><p>' +
          'Long fallback text '.repeat(30) +
          '</p></body></html>',
        'https://example.com/tool',
      ),
    ).toBe(true);
    expect(
      isJsRenderedSpaShell(
        '<html><body><div id="root"></div><script src="/app.js"></script></body></html>',
        'https://example.com/tool',
      ),
    ).toBe(true);

    const richSsr =
      '<html><body><header>' +
      Array.from({ length: 10 }, (_, i) => `<a href="/p${i}">Link ${i}</a>`).join('') +
      '</header><main>' +
      'Server rendered article text for directory listing verification. '.repeat(20) +
      '</main></body></html>';
    expect(isJsRenderedSpaShell(richSsr, 'https://huggingface.co/models/example-model')).toBe(
      false,
    );
    expect(
      isJsRenderedSpaShell(
        richSsr,
        'https://github.com/UnderleveledBuilder/awesome-short-drama-skills/pull/42',
      ),
    ).toBe(false);
    expect(isJsRenderedSpaShell(richSsr, 'https://directory.example/tool')).toBe(false);
  });

  test('verify flow marks JSON registry live/verified and SPA shell js_rendered without incrementing misses', async () => {
    const makeHarness = (row: Record<string, unknown>) => {
      const updates: Array<Record<string, unknown>> = [];
      const upsertedIssues: Array<Record<string, unknown>> = [];
      let selectCall = 0;
      const fakeDb = {
        execute: async () => [],
        select: () => {
          selectCall += 1;
          if (selectCall === 1) {
            return makeSelectChain([{ id: 130, domain: 'loop.example.com' }]);
          }
          return makeSelectChain([row]);
        },
        update: () => ({
          set: (payload: Record<string, unknown>) => {
            updates.push(payload);
            return {
              where: () => ({
                returning: () => Promise.resolve([{ id: Number(row.id ?? 1) }]),
              }),
            };
          },
        }),
      } as unknown as DBOrTx;
      const upsertIssueFn = (async (input: Record<string, unknown>) => {
        upsertedIssues.push(input);
        return { issue: { id: 1 }, action: 'created' };
      }) as unknown as VerifySiteAuthorityPlacementsOptions['upsertIssueFn'];
      const resolveIssueFn = (async () =>
        null) as unknown as VerifySiteAuthorityPlacementsOptions['resolveIssueFn'];
      return { fakeDb, updates, upsertedIssues, upsertIssueFn, resolveIssueFn };
    };

    const hJson = makeHarness({
      id: 701,
      orgId: 'org-1',
      siteId: 130,
      placementKey:
        'registry:registry.modelcontextprotocol.io/v0.1/servers/app.exampleloop%2fmcp/versions/latest',
      kind: 'registry',
      sourceDomain: 'registry.modelcontextprotocol.io',
      title: 'Official MCP Registry',
      listingUrl:
        'https://registry.modelcontextprotocol.io/v0.1/servers/app.exampleloop%2Fmcp/versions/latest',
      targetUrls: ['https://loop.example.com/mcp'],
      status: 'submitted',
      linkRel: 'unknown',
      directoryId: null,
      consecutiveVerifyMisses: 0,
    });
    const resJson = await verifySiteAuthorityPlacementsLiveWithDb(hJson.fakeDb, 'org-1', 130, {
      lookup: publicLookup,
      upsertIssueFn: hJson.upsertIssueFn,
      resolveIssueFn: hJson.resolveIssueFn,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ server: { websiteUrl: 'https://loop.example.com/mcp' } }), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        })) as unknown as typeof fetch,
    });
    expect(resJson).toEqual({ verifiedCount: 1, liveCount: 1, lostCount: 0 });
    expect(hJson.updates[0]).toMatchObject({
      status: 'live',
      linkRel: 'unknown',
      lastVerifyStatus: 'verified',
      lastVerifyHttpCode: 200,
      consecutiveVerifyMisses: 0,
    });
    expect(hJson.upsertedIssues).toHaveLength(0);

    const hSpa = makeHarness({
      id: 702,
      orgId: 'org-1',
      siteId: 130,
      placementKey: 'registry:registry.comfy.org/nodes/exampleloop',
      kind: 'registry',
      sourceDomain: 'registry.comfy.org',
      title: 'Comfy Registry',
      listingUrl: 'https://registry.comfy.org/nodes/exampleloop',
      targetUrls: ['https://loop.example.com'],
      status: 'live',
      linkRel: 'dofollow',
      directoryId: null,
      consecutiveVerifyMisses: 0,
    });
    const resSpa = await verifySiteAuthorityPlacementsLiveWithDb(hSpa.fakeDb, 'org-1', 130, {
      lookup: publicLookup,
      upsertIssueFn: hSpa.upsertIssueFn,
      resolveIssueFn: hSpa.resolveIssueFn,
      fetchImpl: (async () =>
        new Response(
          '<html><body><div id="root"></div><script src="/bundle.js"></script></body></html>',
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        )) as unknown as typeof fetch,
    });
    expect(resSpa).toEqual({ verifiedCount: 0, liveCount: 0, lostCount: 0 });
    expect(hSpa.updates[0]).toMatchObject({
      lastVerifyStatus: 'js_rendered',
      lastVerifyHttpCode: 200,
    });
    expect(hSpa.updates[0]).not.toHaveProperty('consecutiveVerifyMisses');
    expect(hSpa.updates[0]).not.toHaveProperty('status');
    expect(hSpa.upsertedIssues).toHaveLength(0);
  });

  test('incomplete JSON (parse error, >5000 nodes, or >20 depth) never increments misses or downgrades live -> lost', async () => {
    const baseRow = {
      id: 703,
      orgId: 'org-1',
      siteId: 130,
      placementKey: 'registry:api.example/mcp',
      kind: 'registry',
      sourceDomain: 'api.example',
      title: 'Example JSON Registry',
      listingUrl: 'https://api.example/mcp',
      targetUrls: ['https://loop.example.com/mcp'],
      status: 'live',
      linkRel: 'dofollow',
      directoryId: null,
      consecutiveVerifyMisses: 1,
    };

    const bodies = [
      '{not-valid-json',
      JSON.stringify(['https://loop.example.com/mcp', ...Array.from({ length: 5005 }, () => 1)]),
      (() => {
        let nested: unknown = { websiteUrl: 'https://loop.example.com/mcp' };
        for (let i = 0; i < 30; i += 1) nested = { next: nested };
        return JSON.stringify(nested);
      })(),
    ];

    for (const body of bodies) {
      const updates: Array<Record<string, unknown>> = [];
      const upsertedIssues: Array<Record<string, unknown>> = [];
      let selectCall = 0;
      const fakeDb = {
        execute: async () => [],
        select: () => {
          selectCall += 1;
          return selectCall === 1
            ? makeSelectChain([{ id: 130, domain: 'loop.example.com' }])
            : makeSelectChain([baseRow]);
        },
        update: () => ({
          set: (payload: Record<string, unknown>) => {
            updates.push(payload);
            return {
              where: () => ({ returning: () => Promise.resolve([{ id: baseRow.id }]) }),
            };
          },
        }),
      } as unknown as DBOrTx;

      const res = await verifySiteAuthorityPlacementsLiveWithDb(fakeDb, 'org-1', 130, {
        lookup: publicLookup,
        now: new Date('2026-12-25T12:00:00Z'),
        upsertIssueFn: (async (input: Record<string, unknown>) => {
          upsertedIssues.push(input);
          return { issue: { id: 1 }, action: 'created' };
        }) as unknown as VerifySiteAuthorityPlacementsOptions['upsertIssueFn'],
        resolveIssueFn: (async () =>
          null) as unknown as VerifySiteAuthorityPlacementsOptions['resolveIssueFn'],
        fetchImpl: (async () =>
          new Response(body, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as unknown as typeof fetch,
      });

      expect(res).toEqual({ verifiedCount: 0, liveCount: 0, lostCount: 0 });
      expect(updates).toHaveLength(1);
      expect(updates[0]).not.toHaveProperty('status');
      expect(updates[0]).not.toHaveProperty('consecutiveVerifyMisses');
      expect(updates[0]).not.toHaveProperty('lastVerifyStatus');
      expect(updates[0]).toHaveProperty('updatedAt');
      expect(upsertedIssues).toHaveLength(0);
    }
  });

  test('js_rendered rotation advances updatedAt and orders both row and site scheduling by GREATEST(verified_at, updated_at)', async () => {
    const orderClauses: string[] = [];
    const rows = [
      {
        id: 1,
        orgId: 'org-1',
        siteId: 130,
        placementKey: 'registry:spa1.example',
        kind: 'registry',
        sourceDomain: 'notion.site',
        title: 'SPA 1',
        listingUrl: 'https://a.notion.site/1',
        targetUrls: ['https://loop.example.com'],
        status: 'live',
        linkRel: 'unknown',
        directoryId: null,
        consecutiveVerifyMisses: 0,
        verifiedAt: null as Date | null,
        updatedAt: new Date('2026-12-20T00:00:00Z'),
      },
      {
        id: 2,
        orgId: 'org-1',
        siteId: 130,
        placementKey: 'registry:spa2.example',
        kind: 'registry',
        sourceDomain: 'notion.site',
        title: 'SPA 2',
        listingUrl: 'https://b.notion.site/2',
        targetUrls: ['https://loop.example.com'],
        status: 'live',
        linkRel: 'unknown',
        directoryId: null,
        consecutiveVerifyMisses: 0,
        verifiedAt: null as Date | null,
        updatedAt: new Date('2026-12-21T00:00:00Z'),
      },
      {
        id: 3,
        orgId: 'org-1',
        siteId: 130,
        placementKey: 'directory:ssr.example',
        kind: 'directory',
        sourceDomain: 'ssr.example',
        title: 'SSR 3',
        listingUrl: 'https://ssr.example/exampleloop',
        targetUrls: ['https://loop.example.com'],
        status: 'live',
        linkRel: 'dofollow',
        directoryId: null,
        consecutiveVerifyMisses: 0,
        verifiedAt: null as Date | null,
        updatedAt: new Date('2026-12-22T00:00:00Z'),
      },
    ];

    const keyTime = (r: (typeof rows)[number]) =>
      Math.max(r.verifiedAt?.getTime() ?? -Infinity, r.updatedAt.getTime());

    let currentNow = new Date('2026-12-25T05:30:00Z');
    const makeRotatingDb = (phase: 'verify' | 'cron') => {
      let selectCall = 0;
      return {
        execute: async () => [],
        select: () => {
          selectCall += 1;
          if (phase === 'cron' && selectCall === 1) {
            const chain: Record<string, unknown> = {
              from: () => chain,
              innerJoin: () => chain,
              where: () => chain,
              groupBy: () => chain,
              orderBy: (expr: SQL) => {
                orderClauses.push(sqlToString(expr));
                return chain;
              },
              limit: () => Promise.resolve([]),
            };
            return chain;
          }
          if (selectCall === 1) {
            return makeSelectChain([{ id: 130, domain: 'loop.example.com' }]);
          }
          const chain: Record<string, unknown> = {
            from: () => chain,
            where: () => chain,
            orderBy: (expr: SQL) => {
              orderClauses.push(sqlToString(expr));
              const sorted = [...rows].sort((a, b) => keyTime(a) - keyTime(b) || a.id - b.id);
              return Promise.resolve(sorted);
            },
          };
          return chain;
        },
        update: () => ({
          set: (payload: Record<string, unknown>) => ({
            where: () => ({
              returning: () => {
                // Simulate advancing updatedAt / verifiedAt for the rotated row.
                const matchRow = rows.find((r) => !payload.verifiedAt || r.id === 3);
                if (payload.lastVerifyStatus === 'js_rendered') {
                  const target = rows
                    .filter((r) => r.id !== 3)
                    .sort((a, b) => keyTime(a) - keyTime(b) || a.id - b.id)[0];
                  if (target) target.updatedAt = new Date(currentNow);
                } else if (matchRow && payload.lastVerifyStatus === 'verified') {
                  matchRow.verifiedAt = new Date(currentNow);
                  matchRow.updatedAt = new Date(currentNow);
                }
                return Promise.resolve([{ id: 1 }]);
              },
            }),
          }),
        }),
      } as unknown as DBOrTx;
    };

    const seenRound1: string[] = [];
    const seenRound2: string[] = [];
    let round = 1;
    const fetchImpl = (async (input: string | URL | Request) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      (round === 1 ? seenRound1 : seenRound2).push(url);
      if (url.includes('ssr.example')) {
        return new Response('<a href="https://loop.example.com">Visit</a>', { status: 200 });
      }
      return new Response('<html><body>Notion</body></html>', { status: 200 });
    }) as unknown as typeof fetch;

    const r1 = await verifySiteAuthorityPlacementsLiveWithDb(
      makeRotatingDb('verify'),
      'org-1',
      130,
      {
        maxPlacements: 2,
        concurrency: 1,
        now: currentNow,
        lookup: publicLookup,
        fetchImpl,
        resolveIssueFn: (async () =>
          null) as unknown as VerifySiteAuthorityPlacementsOptions['resolveIssueFn'],
      },
    );
    expect(r1).toEqual({ verifiedCount: 0, liveCount: 0, lostCount: 0 });
    expect(seenRound1).toEqual(['https://a.notion.site/1', 'https://b.notion.site/2']);

    round = 2;
    currentNow = new Date('2026-12-26T05:30:00Z');
    const r2 = await verifySiteAuthorityPlacementsLiveWithDb(
      makeRotatingDb('verify'),
      'org-1',
      130,
      {
        maxPlacements: 2,
        concurrency: 1,
        now: currentNow,
        lookup: publicLookup,
        fetchImpl,
        resolveIssueFn: (async () =>
          null) as unknown as VerifySiteAuthorityPlacementsOptions['resolveIssueFn'],
      },
    );
    expect(r2).toEqual({ verifiedCount: 1, liveCount: 1, lostCount: 0 });
    expect(seenRound2).toContain('https://ssr.example/exampleloop');

    await runScheduledAuthorityPlacementsVerify(makeRotatingDb('cron'), {
      maxSites: 10,
      maxPlacementsPerSite: 40,
      siteDelayMs: 0,
      lookup: publicLookup,
      fetchImpl,
    });
    expect(orderClauses[0]?.toLowerCase()).toContain('greatest(');
    expect(orderClauses[2]?.toLowerCase()).toContain('min(greatest(');
  });
});
