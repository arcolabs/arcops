import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

// Match repo unit-test convention so importing routes never requires DATABASE_URL.
mock.module('@/db/client', () => ({ db: {} }));

const { TenantError } = await import('@/lib/db/tenant');
const { createOverviewDirectoriesHandler } = await import('@/routes/api/overview/directories');
const { createDirectoriesCollectionHandler } = await import('@/routes/api/directories/index');
const { createDirectoryItemHandler } = await import('@/routes/api/directories/$id');
const { createMcpHandler } = await import('@/routes/api/mcp');

const pgDialect = new PgDialect();

function createMockRes() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let body: any;
  const res = {
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body;
    },
    get headers() {
      return headers;
    },
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
      return res;
    },
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: any) {
      body = payload;
      return res;
    },
  };
  return res;
}

async function callMcpJsonRpc(
  handler: (req: Request) => Promise<Response>,
  token: string,
  payload: Record<string, unknown>,
) {
  const response = await handler(
    new Request('http://localhost/api/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(payload),
    }),
  );
  const text = await response.text();
  const dataLine = text.split('\n').find((line) => line.startsWith('data: '));
  const json = dataLine ? JSON.parse(dataLine.slice(6)) : JSON.parse(text);
  return { status: response.status, json };
}

describe('P0 #3 overview/directories tenant isolation', () => {
  test('overview/directories.ts is removed from tenant-guard baseline and avoids raw db import', async () => {
    const serverRoot = join(import.meta.dir, '../../../..');
    const baseline = (await import(join(serverRoot, 'eslint.tenant-guard-baseline.mjs'))).default;
    expect(baseline['src/routes/api/overview/directories.ts']).toBeUndefined();

    const source = readFileSync(join(serverRoot, 'src/routes/api/overview/directories.ts'), 'utf8');
    expect(source).not.toContain("from '@/lib/db'");
    expect(source).toContain('withTenant');
  });

  test('fails closed when withTenant rejects request', async () => {
    let executed = false;
    const handler = createOverviewDirectoriesHandler({
      withTenantFn: async (_req, res) => {
        return res.status(401).json({ error: { code: 'tenant_unbound' } });
      },
      executeFn: async () => {
        executed = true;
        return [] as any;
      },
    });

    const res = createMockRes();
    await handler({ method: 'GET', query: { period: '30d' } }, res);
    expect(res.statusCode).toBe(401);
    expect(executed).toBe(false);
  });

  test('scopes every aggregation query to tdb.orgId via INNER JOIN sites', async () => {
    const orgId = 'org_tenant_alpha';
    const capturedQueries: Array<{ sql: string; params: unknown[] }> = [];
    const handler = createOverviewDirectoriesHandler({
      withTenantFn: async (_req, _res, fn) => fn({ orgId } as any),
      executeFn: async (query: SQL) => {
        const compiled = pgDialect.sqlToQuery(query);
        capturedQueries.push({ sql: compiled.sql, params: compiled.params });
        if (capturedQueries.length === 1) {
          return [
            {
              id: 1,
              slug: 'saashub',
              name: 'SaaSHub',
              homepage_url: 'https://saashub.com',
              submission_url: null,
              category: 'Directory',
              curated_slug: null,
              source: 'manual',
            },
          ] as any;
        }
        if (capturedQueries.length === 2) {
          return [
            {
              slug: 'saashub',
              sites_planned: 0,
              sites_submitted: 1,
              sites_live: 2,
              sites_rejected: 0,
            },
          ] as any;
        }
        if (capturedQueries.length === 3) {
          return [{ slug: 'saashub', visitors: 7, sessions: 12 }] as any;
        }
        return [{ slug: 'saashub', conversions: 1, revenue: 4900, paying_sites: 1 }] as any;
      },
    });

    const res = createMockRes();
    await handler({ method: 'GET', query: { period: '30d' } }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body.directories).toHaveLength(1);
    expect(res.body.directories[0].status_counts.live).toBe(2);
    expect(res.body.directories[0].metrics.revenue_cents).toBe(4900);

    expect(capturedQueries).toHaveLength(4);

    // 1. Submissions aggregation: INNER JOIN sites inside LEFT JOIN preserves zero-count directories.
    const subQuery = capturedQueries[1];
    expect(subQuery.sql).toContain('FROM site_directory_submissions sds');
    expect(subQuery.sql).toContain('INNER JOIN sites ON sites.id = sds.site_id AND sites.org_id =');
    expect(subQuery.params).toContain(orgId);

    // 2. Sessions aggregation.
    const sessQuery = capturedQueries[2];
    expect(sessQuery.sql).toContain('FROM sessions sess');
    expect(sessQuery.sql).toContain(
      'INNER JOIN sites ON sites.id = sess.site_id AND sites.org_id =',
    );
    expect(sessQuery.sql).toContain('::timestamptz');
    expect(sessQuery.params).toContain(orgId);

    // 3. Stripe charges + customers aggregation: both tables joined to sites.org_id.
    const convQuery = capturedQueries[3];
    expect(convQuery.sql).toContain('FROM stripe_charges ch');
    expect(convQuery.sql).toContain('INNER JOIN sites ON sites.id = ch.site_id AND sites.org_id =');
    expect(convQuery.sql).toContain('INNER JOIN stripe_customers sc');
    expect(convQuery.sql).toContain(
      'INNER JOIN sites customer_sites\n        ON customer_sites.id = sc.site_id\n       AND customer_sites.org_id =',
    );
    expect(convQuery.sql).toContain('::timestamptz');
    expect(convQuery.params.filter((p) => p === orgId).length).toBeGreaterThanOrEqual(2);
  });

  test('rejects non-GET methods with 405', async () => {
    const handler = createOverviewDirectoriesHandler();
    const res = createMockRes();
    await handler({ method: 'POST', query: {} }, res);
    expect(res.statusCode).toBe(405);
  });
});

describe('P0 #3 global directories catalog admin guards', () => {
  test('GET /api/directories remains readable by authenticated non-admin callers', async () => {
    const rows = [{ id: 1, slug: 'saashub', name: 'SaaSHub', isActive: true }];
    const handler = createDirectoriesCollectionHandler({
      requirePlatformAdminActorFn: async () => null,
      dbClient: {
        select: () => ({
          from: () => ({
            where: () => ({
              orderBy: async () => rows,
            }),
          }),
        }),
      } as any,
    });

    const res = createMockRes();
    await handler({ method: 'GET' }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ directories: rows });
  });

  test('POST /api/directories returns 403 for non-admin without inserting', async () => {
    let inserted = false;
    const handler = createDirectoriesCollectionHandler({
      requirePlatformAdminActorFn: async () => null,
      dbClient: {
        insert: () => {
          inserted = true;
          throw new Error('should not be called');
        },
      } as any,
    });

    const res = createMockRes();
    await handler(
      {
        method: 'POST',
        body: { slug: 'evil-dir', name: 'Evil', homepage_url: 'https://evil.example' },
      },
      res,
    );
    expect(res.statusCode).toBe(403);
    expect(res.body?.error?.code).toBe('platform_admin_required');
    expect(inserted).toBe(false);
  });

  test('POST /api/directories succeeds for platform admin', async () => {
    const created = { id: 9, slug: 'new-dir', name: 'New Dir', homepageUrl: 'https://new.example' };
    const handler = createDirectoriesCollectionHandler({
      requirePlatformAdminActorFn: async () => ({
        baUserId: 'ba-admin-1',
        actor: 'browser:ba-user:ba-admin-1',
        source: 'browser',
      }),
      dbClient: {
        insert: () => ({
          values: () => ({
            returning: async () => [created],
          }),
        }),
      } as any,
    });

    const res = createMockRes();
    await handler(
      {
        method: 'POST',
        body: { slug: 'new-dir', name: 'New Dir', homepage_url: 'https://new.example' },
      },
      res,
    );
    expect(res.statusCode).toBe(201);
    expect(res.body).toEqual({ directory: created });
  });

  test('PUT and DELETE /api/directories/$id return 403 for non-admin without updating', async () => {
    let updated = false;
    const handler = createDirectoryItemHandler({
      requirePlatformAdminActorFn: async () => null,
      dbClient: {
        update: () => {
          updated = true;
          throw new Error('should not be called');
        },
      } as any,
    });

    for (const method of ['PUT', 'DELETE'] as const) {
      const res = createMockRes();
      await handler({ method, query: { id: '42' }, body: { name: 'Hijacked' } }, res);
      expect(res.statusCode).toBe(403);
      expect(res.body?.error?.code).toBe('platform_admin_required');
    }
    expect(updated).toBe(false);
  });

  test('PUT and DELETE /api/directories/$id succeed for platform admin', async () => {
    const handler = createDirectoryItemHandler({
      requirePlatformAdminActorFn: async () => ({
        baUserId: 'ba-admin-1',
        actor: 'ts-token:user:1',
        source: 'ts-token',
      }),
      dbClient: {
        update: () => ({
          set: (patch: any) => ({
            where: () => ({
              returning: async () => [{ id: 42, ...patch }],
            }),
          }),
        }),
      } as any,
    });

    const putRes = createMockRes();
    await handler({ method: 'PUT', query: { id: '42' }, body: { name: 'Updated' } }, putRes);
    expect(putRes.statusCode).toBe(200);
    expect(putRes.body.directory.name).toBe('Updated');

    const delRes = createMockRes();
    await handler({ method: 'DELETE', query: { id: '42' } }, delRes);
    expect(delRes.statusCode).toBe(200);
    expect(delRes.body.directory.isActive).toBe(false);
  });

  test('non-PUT/DELETE on /api/directories/$id returns 405', async () => {
    const handler = createDirectoryItemHandler();
    const res = createMockRes();
    await handler({ method: 'GET', query: { id: '42' } }, res);
    expect(res.statusCode).toBe(405);
  });
});

describe('P0 #2 MCP authority placement tools', () => {
  const sampleOverview = {
    siteDomain: 'partner.example.com',
    placements: [
      {
        id: 1,
        placementKey: 'directory:saashub.com',
        kind: 'directory' as const,
        sourceDomain: 'saashub.com',
        title: 'SaaSHub',
        listingUrl: 'https://www.saashub.com/exampleapp-alternatives',
        targetUrls: ['https://partner.example.com'],
        status: 'live' as const,
        linkRel: 'dofollow' as const,
        directoryId: 91,
        utmCampaignId: null,
        notes: null,
        submittedAt: '2026-12-20T00:00:00.000Z',
        verifiedAt: '2026-12-25T00:00:00.000Z',
        referralSessions28d: 14,
      },
      {
        id: 2,
        placementKey: 'directory:futuretools.io',
        kind: 'directory' as const,
        sourceDomain: 'futuretools.io',
        title: 'FutureTools',
        listingUrl: null,
        targetUrls: ['https://partner.example.com'],
        status: 'submitted' as const,
        linkRel: 'unknown' as const,
        directoryId: 33,
        utmCampaignId: null,
        notes: null,
        submittedAt: '2026-12-25T00:00:00.000Z',
        verifiedAt: null,
        referralSessions28d: 0,
      },
    ],
    unclaimedChannels: [
      {
        kind: 'registry' as const,
        sourceDomain: 'pkg.go.dev',
        name: 'Go Package Registry',
        submissionUrl: 'https://pkg.go.dev',
        category: 'Registry',
        expectedLinkRel: 'dofollow' as const,
        claimedBySiteCount: 1,
        liveOnSiteCount: 1,
      },
    ],
    summary: {
      total: 2,
      live: 1,
      dofollowLive: 1,
      submitted: 1,
      lost: 0,
      rejected: 0,
      unclaimed: 1,
      referralSessions28d: 14,
    },
  };

  function makeFakeTenantDb(overrides: Partial<Record<string, any>> = {}) {
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const tdb = {
      assertSiteInOrg: async (siteId: number) => {
        calls.push({ method: 'assertSiteInOrg', args: [siteId] });
      },
      recordMcpToolCall: async (entry: unknown) => {
        calls.push({ method: 'recordMcpToolCall', args: [entry] });
      },
      listSiteAuthorityPlacements: async (siteId: number, options: unknown) => {
        calls.push({ method: 'listSiteAuthorityPlacements', args: [siteId, options] });
        return sampleOverview;
      },
      upsertSiteAuthorityPlacements: async (siteId: number, items: unknown, options: unknown) => {
        calls.push({ method: 'upsertSiteAuthorityPlacements', args: [siteId, items, options] });
        return {
          upsertedCount: Array.isArray(items) ? items.length : 0,
          retiredCount: Array.isArray((options as any)?.retirePlacementKeys)
            ? (options as any).retirePlacementKeys.length
            : 0,
          placementIds: [1],
          retiredKeys: (options as any)?.retirePlacementKeys ?? [],
        };
      },
      verifySiteAuthorityPlacementsLive: async (siteId: number, options: unknown) => {
        calls.push({ method: 'verifySiteAuthorityPlacementsLive', args: [siteId, options] });
        return { verifiedCount: 1, liveCount: 1, lostCount: 0 };
      },
      ...overrides,
    };
    return { tdb, calls };
  }

  test('root package.json preserves Zod 4.3.6 override', () => {
    const rootPkg = JSON.parse(
      readFileSync(join(import.meta.dir, '../../../../../../package.json'), 'utf8'),
    );
    expect(rootPkg.overrides?.zod).toBe('4.3.6');
  });

  test('read-scope key sees list_authority_placements only and filters status cleanly', async () => {
    const { tdb, calls } = makeFakeTenantDb();
    const handler = createMcpHandler({
      resolveApiKeyFn: async () => ({
        orgId: 'org-read',
        userId: null,
        email: null,
        keyId: 'key-read',
        scope: 'read',
        source: 'ba-key',
        viaToken: 1,
        siteConstraint: null,
        siteConstraints: null,
      }),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => false,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
    });

    const listRes = await callMcpJsonRpc(handler, 'tok-read', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    });
    expect(listRes.status).toBe(200);
    const toolNames = listRes.json.result.tools.map((t: any) => t.name);
    expect(toolNames).toContain('list_authority_placements');
    expect(toolNames).not.toContain('upsert_authority_placements');

    const callRes = await callMcpJsonRpc(handler, 'tok-read', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'list_authority_placements',
        arguments: { siteId: 6, status: 'live' },
      },
    });
    expect(callRes.status).toBe(200);
    const parsed = JSON.parse(callRes.json.result.content[0].text);
    expect(parsed.placements).toHaveLength(1);
    expect(parsed.placements[0].sourceDomain).toBe('saashub.com');
    expect(calls.find((c) => c.method === 'listSiteAuthorityPlacements')?.args).toEqual([
      6,
      { readOnly: true, includeSiblingChannels: true },
    ]);

    const unclaimedRes = await callMcpJsonRpc(handler, 'tok-read', {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'list_authority_placements',
        arguments: { siteId: 6, status: 'unclaimed' },
      },
    });
    const parsedUnclaimed = JSON.parse(unclaimedRes.json.result.content[0].text);
    expect(parsedUnclaimed.unclaimedChannels).toHaveLength(1);
  });

  test('site-constrained key disables sibling channels and rejects cross-site access', async () => {
    const { tdb, calls } = makeFakeTenantDb();
    const handler = createMcpHandler({
      resolveApiKeyFn: async () => ({
        orgId: 'org-scoped',
        userId: null,
        email: null,
        keyId: 'key-site-130',
        scope: 'read',
        source: 'ba-key',
        viaToken: 1,
        siteConstraint: null,
        siteConstraints: [130],
      }),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => false,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
    });

    const allowed = await callMcpJsonRpc(handler, 'tok-site', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'list_authority_placements',
        arguments: { siteId: 130 },
      },
    });
    expect(allowed.json.result.isError).toBeUndefined();
    expect(calls.find((c) => c.method === 'listSiteAuthorityPlacements')?.args).toEqual([
      130,
      { readOnly: true, includeSiblingChannels: false },
    ]);

    const denied = await callMcpJsonRpc(handler, 'tok-site', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'list_authority_placements',
        arguments: { siteId: 6 },
      },
    });
    expect(denied.json.result?.isError || denied.json.error).toBeTruthy();
  });

  test('write-scope key supports upsert, retire, verifyLive, and verify_live with audit logs', async () => {
    const auditEvents: any[] = [];
    const { tdb, calls } = makeFakeTenantDb();
    const handler = createMcpHandler({
      resolveApiKeyFn: async () => ({
        orgId: 'org-write',
        userId: null,
        email: null,
        keyId: 'key-write',
        scope: 'write',
        source: 'ba-key',
        viaToken: 1,
        siteConstraint: null,
        siteConstraints: null,
      }),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => false,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async (entry: any) => {
        auditEvents.push(entry);
        return {} as any;
      },
    });

    const listRes = await callMcpJsonRpc(handler, 'tok-write', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    });
    const toolNames = listRes.json.result.tools.map((t: any) => t.name);
    expect(toolNames).toContain('list_authority_placements');
    expect(toolNames).toContain('upsert_authority_placements');

    const emptyRes = await callMcpJsonRpc(handler, 'tok-write', {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'upsert_authority_placements',
        arguments: { siteId: 6 },
      },
    });
    expect(emptyRes.json.result.isError).toBe(true);
    expect(JSON.parse(emptyRes.json.result.content[0].text).error.code).toBe(
      'authority_placement_invalid',
    );

    const upsertRes = await callMcpJsonRpc(handler, 'tok-write', {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'upsert_authority_placements',
        arguments: {
          siteId: 6,
          placements: [
            {
              kind: 'directory',
              sourceDomain: 'saashub.com',
              title: 'SaaSHub',
              listingUrl: 'https://www.saashub.com/exampleapp-alternatives',
              status: 'live',
              linkRel: 'dofollow',
            },
          ],
          retirePlacementKeys: ['directory:old.example'],
          verifyLive: true,
        },
      },
    });
    expect(upsertRes.json.result.isError).toBeUndefined();
    const upsertPayload = JSON.parse(upsertRes.json.result.content[0].text);
    expect(upsertPayload.upsertedCount).toBe(1);
    expect(upsertPayload.retiredCount).toBe(1);
    expect(upsertPayload.verification.liveCount).toBe(1);
    expect(auditEvents[0].action).toBe('site.authority_placements_upserted');
    expect(auditEvents[0].req.apiKey).toEqual({ id: 'key-write', scope: 'write' });

    const verifyRes = await callMcpJsonRpc(handler, 'tok-write', {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'upsert_authority_placements',
        arguments: {
          siteId: 6,
          action: 'verify_live',
          placementIds: [1],
        },
      },
    });
    expect(verifyRes.json.result.isError).toBeUndefined();
    const verifyPayload = JSON.parse(verifyRes.json.result.content[0].text);
    expect(verifyPayload.verification.verifiedCount).toBe(1);
    expect(calls.some((c) => c.method === 'verifySiteAuthorityPlacementsLive')).toBe(true);
    expect(auditEvents[1].action).toBe('site.authority_placements_verified');
  });

  test('maps TenantError from authority methods to structured MCP error', async () => {
    const { tdb } = makeFakeTenantDb({
      upsertSiteAuthorityPlacements: async () => {
        throw new TenantError(422, 'invalid_listing_url', 'listingUrl must use https://.');
      },
    });
    const handler = createMcpHandler({
      resolveApiKeyFn: async () => ({
        orgId: 'org-write',
        userId: null,
        email: null,
        keyId: 'key-write',
        scope: 'write',
        source: 'ba-key',
        viaToken: 1,
        siteConstraint: null,
        siteConstraints: null,
      }),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => false,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
    });

    const errRes = await callMcpJsonRpc(handler, 'tok-write', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'upsert_authority_placements',
        arguments: {
          siteId: 6,
          placements: [
            {
              kind: 'directory',
              sourceDomain: 'bad.example',
              title: 'Bad',
              listingUrl: 'http://127.0.0.1/bad',
            },
          ],
        },
      },
    });
    expect(errRes.json.result.isError).toBe(true);
    expect(JSON.parse(errRes.json.result.content[0].text).error.code).toBe('invalid_listing_url');
  });

  test('upsert_authority_placements accepts v2 statuses and optional ledger fields', async () => {
    const { tdb, calls } = makeFakeTenantDb();
    const handler = createMcpHandler({
      resolveApiKeyFn: async () => ({
        orgId: 'org-write',
        userId: null,
        email: null,
        keyId: 'key-write',
        scope: 'write',
        source: 'ba-key',
        viaToken: 1,
        siteConstraint: null,
        siteConstraints: null,
      }),
      forOrgFn: () => tdb as any,
      featureAllowedForOrgIdFn: async () => false,
      rateLimitOrgApiFn: () => null,
      logAuditFn: async () => ({}) as any,
    });

    const res = await callMcpJsonRpc(handler, 'tok-write', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'upsert_authority_placements',
        arguments: {
          siteId: 6,
          placements: [
            {
              kind: 'directory',
              sourceDomain: 'sourceforge.net',
              title: 'SourceForge',
              status: 'needs_verification',
              costCents: 1900,
              badgeRequired: false,
              followUpAt: '2026-12-30T00:00:00.000Z',
              ownerChannel: 'email',
              inboxThreadId: 2076,
            },
            {
              kind: 'directory',
              sourceDomain: 'betalist.com',
              title: 'BetaList',
              status: 'planned',
              costCents: 12900,
              badgeRequired: false,
            },
          ],
        },
      },
    });
    expect(res.json.result.isError).toBeUndefined();
    const upsertCall = calls.find((c) => c.method === 'upsertSiteAuthorityPlacements');
    expect(upsertCall?.args[1]).toEqual([
      {
        placementKey: undefined,
        kind: 'directory',
        sourceDomain: 'sourceforge.net',
        title: 'SourceForge',
        status: 'needs_verification',
        directoryId: undefined,
        costCents: 1900,
        badgeRequired: false,
        followUpAt: '2026-12-30T00:00:00.000Z',
        ownerChannel: 'email',
        inboxThreadId: 2076,
      },
      {
        placementKey: undefined,
        kind: 'directory',
        sourceDomain: 'betalist.com',
        title: 'BetaList',
        status: 'planned',
        directoryId: undefined,
        costCents: 12900,
        badgeRequired: false,
      },
    ]);
  });
});
