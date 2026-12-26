import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { is, SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

mock.module('@/db/client', () => ({ db: {} }));

const { AGENT_RUNTIME_STALE_MS, listWorkspaceAgentOverview } = await import('@/lib/agent-jobs');
const { auth } = await import('@/lib/auth');
const { createAgentOverviewHandler, routeHandler } = await import('@/routes/api/agent/overview');
const { withAuthOrToken } = await import('@/lib/withAuthOrToken');

function makeMockRes() {
  const out: { statusCode: number; body: any; headers: Record<string, string> } = {
    statusCode: 0,
    body: null,
    headers: {},
  };
  const res: any = {
    status(code: number) {
      out.statusCode = code;
      return res;
    },
    json(payload: any) {
      out.body = payload;
      return res;
    },
    setHeader(name: string, val: string) {
      out.headers[name.toLowerCase()] = String(val);
      return res;
    },
  };
  return { res, out };
}

function makeCapturingSelectDb(results: any[][]) {
  const queue = [...results];
  const capturedQueries: Array<{ sql: string; params: unknown[] }> = [];
  const capturedLimits: Array<number | undefined> = [];
  const dialect = new PgDialect();

  const db: any = {
    select: (fields?: Record<string, unknown>) => {
      if (fields) {
        for (const val of Object.values(fields)) {
          if (is(val, SQL)) {
            capturedQueries.push(dialect.sqlToQuery(val));
          }
        }
      }
      const result = queue.shift() ?? [];
      let limitVal: number | undefined;
      const promise = Promise.resolve().then(() => result);
      const builder: any = {
        from: () => builder,
        innerJoin: () => builder,
        leftJoin: () => builder,
        where(cond: SQL) {
          if (cond) {
            capturedQueries.push(dialect.sqlToQuery(cond));
          }
          return builder;
        },
        groupBy: () => builder,
        orderBy: () => builder,
        limit(n: number) {
          limitVal = n;
          capturedLimits.push(n);
          return builder;
        },
        then: (onFulfilled: any, onRejected: any) => promise.then(onFulfilled, onRejected),
      };
      void limitVal;
      return builder;
    },
  };

  return {
    db,
    capturedQueries,
    capturedLimits,
    remaining: () => queue.length,
  };
}

describe('GET /api/agent/overview handler', () => {
  test('rejects non-GET methods with 405 and Allow: GET', async () => {
    const handler = createAgentOverviewHandler({
      withTenantFn: async (_req: any, _res: any, fn: any) => fn({ orgId: 'org-1' } as any),
      listOverviewFn: async () => ({ runtimes: [], products: [], jobs: [], members: [] }),
    });

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const { res, out } = makeMockRes();
      await handler({ method, query: {}, headers: {} }, res);
      expect(out.statusCode).toBe(405);
      expect(out.headers.allow).toBe('GET');
      expect(out.body?.error?.code).toBe('method_not_allowed');
    }
  });

  test('passes parsed numeric limit to listWorkspaceAgentOverview and leaves invalid values undefined', async () => {
    const seenLimits: Array<number | undefined> = [];
    const seenOrgs: string[] = [];

    const handler = createAgentOverviewHandler({
      withTenantFn: async (_req: any, _res: any, fn: any) => fn({ orgId: 'org-tenant-a' } as any),
      listOverviewFn: async (_db, input) => {
        seenOrgs.push(input.orgId);
        seenLimits.push(input.limit);
        return { runtimes: [], products: [], jobs: [], members: [] };
      },
    });

    for (const query of [
      {},
      { limit: '' },
      { limit: 'not-a-number' },
      { limit: '0' },
      { limit: '-5' },
      { limit: '15' },
      { limit: '250' },
    ]) {
      const { res, out } = makeMockRes();
      await handler({ method: 'GET', query, headers: {} }, res);
      expect(out.statusCode).toBe(200);
    }

    expect(seenOrgs).toEqual([
      'org-tenant-a',
      'org-tenant-a',
      'org-tenant-a',
      'org-tenant-a',
      'org-tenant-a',
      'org-tenant-a',
      'org-tenant-a',
    ]);
    expect(seenLimits).toEqual([undefined, undefined, undefined, 0, -5, 15, 250]);
  });

  test('enforces read scope, unified_inbox feature gate, and org-wide site constraint', async () => {
    const verifySpy = spyOn(auth.api, 'verifyApiKey');
    const sessionSpy = spyOn(auth.api, 'getSession').mockResolvedValue(null as any);
    try {
      // 1. Missing auth -> 401
      const unauth = makeMockRes();
      await routeHandler(
        { method: 'GET', url: '/api/agent/overview', headers: {}, query: {} },
        unauth.res,
      );
      expect(unauth.out.statusCode).toBe(401);

      // 2. agent_runtime key cannot read workspace overview -> 403
      verifySpy.mockResolvedValue({
        valid: true,
        key: {
          id: 'key_rt',
          referenceId: 'org-1',
          enabled: true,
          permissions: { arcops: ['agent_runtime'] },
          metadata: null,
        },
      } as any);
      const rtRes = makeMockRes();
      await routeHandler(
        {
          method: 'GET',
          url: '/api/agent/overview',
          headers: { authorization: 'Bearer arcops_rt_123' },
          query: {},
        },
        rtRes.res,
      );
      expect(rtRes.out.statusCode).toBe(403);
      expect(rtRes.out.body?.error?.code).toBe('insufficient_scope');

      // 3. Site-constrained read key -> 403 site_constraint_violation
      verifySpy.mockResolvedValue({
        valid: true,
        key: {
          id: 'key_site_read',
          referenceId: 'org-1',
          enabled: true,
          permissions: { arcops: ['read'] },
          metadata: { siteId: 42 },
        },
      } as any);
      const siteReadRes = makeMockRes();
      await routeHandler(
        {
          method: 'GET',
          url: '/api/agent/overview',
          headers: { authorization: 'Bearer arcops_site42_read' },
          query: {},
        },
        siteReadRes.res,
      );
      expect(siteReadRes.out.statusCode).toBe(403);
      expect(siteReadRes.out.body?.error?.code).toBe('site_constraint_violation');

      // 4. Read key denied when unified_inbox feature grant is absent -> 404
      verifySpy.mockResolvedValue({
        valid: true,
        key: {
          id: 'key_org_read',
          referenceId: 'org-1',
          enabled: true,
          permissions: { arcops: ['read'] },
          metadata: null,
        },
      } as any);
      const inner = createAgentOverviewHandler({
        withTenantFn: async (_req: any, _res: any, fn: any) => fn({ orgId: 'org-1' } as any),
        listOverviewFn: async () => ({ runtimes: [], products: [], jobs: [], members: [] }),
      });
      const featureDeniedWrapped = withAuthOrToken(
        inner,
        { requiredScope: 'read', requireFeature: 'unified_inbox' },
        {
          resolveApiKeyFn: async () => ({
            orgId: 'org-1',
            scope: 'read',
            siteConstraint: null,
            source: 'ba-key',
            userId: null,
            email: null,
            viaToken: null,
            keyId: 'key_org_read',
          }),
          ensureFeatureFn: async (_req, res) => {
            res
              .status(404)
              .json({ error: { code: 'feature_unavailable', message: 'Not enabled' } });
            return false;
          },
        },
      );
      const deniedRes = makeMockRes();
      await featureDeniedWrapped(
        {
          method: 'GET',
          url: '/api/agent/overview',
          headers: { authorization: 'Bearer arcops_read_123' },
          query: {},
        },
        deniedRes.res,
      );
      expect(deniedRes.out.statusCode).toBe(404);

      // 5. Read key allowed when unified_inbox feature grant is active -> 200
      const featureAllowedWrapped = withAuthOrToken(
        inner,
        { requiredScope: 'read', requireFeature: 'unified_inbox' },
        {
          resolveApiKeyFn: async () => ({
            orgId: 'org-1',
            scope: 'read',
            siteConstraint: null,
            source: 'ba-key',
            userId: null,
            email: null,
            viaToken: null,
            keyId: 'key_org_read',
          }),
          ensureFeatureFn: async () => true,
        },
      );
      const allowedRes = makeMockRes();
      await featureAllowedWrapped(
        {
          method: 'GET',
          url: '/api/agent/overview',
          headers: { authorization: 'Bearer arcops_read_123' },
          query: {},
        },
        allowedRes.res,
      );
      expect(allowedRes.out.statusCode).toBe(200);
      expect(allowedRes.out.body).toEqual({ runtimes: [], products: [], jobs: [], members: [] });
    } finally {
      verifySpy.mockRestore();
      sessionSpy.mockRestore();
    }
  });
});

describe('listWorkspaceAgentOverview', () => {
  let nowSpy: ReturnType<typeof spyOn> | null = null;

  beforeEach(() => {
    nowSpy?.mockRestore();
    nowSpy = null;
  });

  afterAll(() => {
    nowSpy?.mockRestore();
  });

  test('scopes queries to orgId, clamps limit 1..50, sanitizes logTail, and never leaks leaseToken', async () => {
    const fixedNow = new Date('2026-12-09T10:00:00.000Z');
    nowSpy = spyOn(Date, 'now').mockReturnValue(fixedNow.getTime());

    const freshHb = new Date(fixedNow.getTime() - 10_000);
    const staleHb = new Date(fixedNow.getTime() - AGENT_RUNTIME_STALE_MS - 5_000);
    const pastStaleAfter = new Date(fixedNow.getTime() - 60_000);
    const futureStaleAfter = new Date(fixedNow.getTime() + 60_000);
    const synced1 = new Date('2026-12-09T08:00:00.000Z');
    const synced2 = new Date('2026-12-09T09:30:00.000Z');
    const jobCreated = new Date('2026-12-09T09:50:00.000Z');
    const jobUpdated = new Date('2026-12-09T09:51:00.000Z');

    const { db, capturedQueries, capturedLimits, remaining } = makeCapturingSelectDb([
      // 1. agent_runtimes
      [
        {
          id: 11,
          orgId: 'org-alpha',
          siteId: 101,
          siteIdsJson: [101],
          ownershipScope: 'site',
          ownerUserId: 'u-1',
          dispatchPolicy: 'private',
          allowedDispatcherUserIdsJson: [],
          runtimeUid: 'rt_fresh',
          machineName: 'maco-daemon',
          capabilitiesJson: ['draft_reply', 'diag'],
          boundDomainsJson: ['cronpulse.example.com'],
          driver: 'claude',
          lastHeartbeatAt: freshHb,
          status: 'online',
        },
        {
          id: 12,
          orgId: 'org-alpha',
          siteId: null,
          siteIdsJson: [],
          ownershipScope: 'org',
          ownerUserId: null,
          dispatchPolicy: 'private',
          allowedDispatcherUserIdsJson: [],
          runtimeUid: 'rt_stale',
          machineName: 'old-box',
          capabilitiesJson: ['draft_reply'],
          boundDomainsJson: [],
          driver: null,
          lastHeartbeatAt: staleHb,
          status: 'online',
        },
      ],
      // 2. runtime job stats
      [
        { runtimeId: 11, jobsLast24h: 7, activeJobs: 2 },
        { runtimeId: 12, jobsLast24h: 1, activeJobs: 0 },
      ],
      // 3. non-archived sites + policy
      [
        {
          siteId: 101,
          name: 'CronPulse',
          domain: 'cronpulse.example.com',
          enabledWorkflowsJson: { auto_draft_on_inbound: true },
        },
        {
          siteId: 102,
          name: 'ExampleApp',
          domain: 'partner.example.com',
          enabledWorkflowsJson: null,
        },
      ],
      // 4. fact sheet nodes
      [
        {
          siteId: 101,
          factKind: 'auto_derived',
          status: 'active',
          staleAfter: futureStaleAfter,
          updatedAt: synced1,
        },
        {
          siteId: 101,
          factKind: 'auto_derived',
          status: 'active',
          staleAfter: pastStaleAfter,
          updatedAt: synced2,
        },
        {
          siteId: 101,
          factKind: 'policy',
          status: 'active',
          staleAfter: pastStaleAfter,
          updatedAt: synced1,
        },
      ],
      // 5. recent jobs
      [
        {
          jobUid: 'job_123',
          siteId: 101,
          siteName: 'CronPulse',
          siteDomain: 'cronpulse.example.com',
          threadId: 500,
          threadSubject: 'Refund request',
          threadChannel: 'email',
          issueId: null,
          issueTitle: null,
          kind: 'draft_reply',
          status: 'failed',
          runtimeMachineName: 'maco-daemon',
          resultDraftId: null,
          resultPrUrl: null,
          resultSummary: null,
          errorMessage: 'upstream timeout for arcops_secret_err_999',
          logTail:
            'calling tool with arcops_secret_1234567890 and lease_0123456789abcdef0123456789',
          leaseToken: 'lease_should_never_leak',
          createdAt: jobCreated,
          updatedAt: jobUpdated,
        },
        {
          jobUid: 'job_124',
          siteId: 102,
          siteName: 'ExampleApp',
          siteDomain: 'partner.example.com',
          threadId: 501,
          threadSubject: null,
          threadChannel: 'telegram',
          issueId: null,
          issueTitle: null,
          kind: 'draft_reply',
          status: 'completed',
          runtimeMachineName: null,
          resultDraftId: 77,
          resultPrUrl: null,
          resultSummary: null,
          errorMessage: null,
          logTail: '\u0000\u0007',
          leaseToken: 'lease_secret_2',
          createdAt: jobCreated,
          updatedAt: jobUpdated,
        },
        {
          jobUid: 'job_125',
          siteId: 101,
          siteName: 'CronPulse',
          siteDomain: 'cronpulse.example.com',
          threadId: null,
          threadSubject: null,
          threadChannel: null,
          issueId: 88,
          issueTitle: 'Broken backlink target',
          kind: 'fix_issue',
          status: 'completed',
          runtimeMachineName: 'maco-daemon',
          resultDraftId: null,
          resultPrUrl: 'https://github.com/arcolabs/cronpulse/pull/12',
          resultSummary: 'Restored 200 redirect with arcops_secret_leak_check',
          errorMessage: null,
          logTail: null,
          leaseToken: 'lease_secret_3',
          createdAt: jobCreated,
          updatedAt: jobUpdated,
        },
      ],
      // 6. workspace members
      [
        {
          userId: 'u-1',
          role: 'owner',
          name: 'Kai',
          email: 'kai@cronpulse.example.com',
        },
      ],
    ]);

    const overview = await listWorkspaceAgentOverview(db, {
      orgId: 'org-alpha',
      limit: 999,
      viewerUserId: 'u-1',
      viewerRole: 'owner',
    });
    expect(remaining()).toBe(0);
    expect(capturedLimits).toEqual([50]);

    // Every where clause uses org-alpha or siteIds scoped from org-alpha, and excludes archived sites.
    const serializedSql = capturedQueries
      .map((q) => `${q.sql} :: ${JSON.stringify(q.params)}`)
      .join('\n');
    expect(serializedSql).toContain('org-alpha');
    expect(serializedSql).toContain('"sites"."archived_at" is null');

    expect(overview.runtimes).toEqual([
      {
        id: 11,
        runtimeUid: 'rt_fresh',
        machineName: 'maco-daemon',
        status: 'online',
        online: true,
        capabilities: ['draft_reply', 'diag'],
        boundDomains: ['cronpulse.example.com'],
        driver: 'claude',
        siteIds: [101],
        ownerUserId: 'u-1',
        ownerName: 'Kai',
        ownerEmail: 'kai@cronpulse.example.com',
        dispatchPolicy: 'private',
        allowedDispatcherUserIds: [],
        canEditPolicy: true,
        canDowngradePolicy: false,
        canDispatch: true,
        lastHeartbeatAt: freshHb.toISOString(),
        jobsLast24h: 7,
        activeJobs: 2,
      },
      {
        id: 12,
        runtimeUid: 'rt_stale',
        machineName: 'old-box',
        status: 'offline',
        online: false,
        capabilities: ['draft_reply'],
        boundDomains: [],
        driver: null,
        siteIds: [],
        ownerUserId: null,
        ownerName: null,
        ownerEmail: null,
        dispatchPolicy: 'private',
        allowedDispatcherUserIds: [],
        canEditPolicy: false,
        canDowngradePolicy: false,
        canDispatch: false,
        lastHeartbeatAt: staleHb.toISOString(),
        jobsLast24h: 1,
        activeJobs: 0,
      },
    ]);
    expect(overview.members).toEqual([
      { userId: 'u-1', name: 'Kai', email: 'kai@cronpulse.example.com', role: 'owner' },
    ]);

    expect(overview.products).toEqual([
      {
        siteId: 101,
        name: 'CronPulse',
        domain: 'cronpulse.example.com',
        autoDraftEnabled: true,
        factsCount: 2,
        policyCardsCount: 1,
        factsStaleCount: 2,
        factsLastSyncedAt: synced2.toISOString(),
      },
      {
        siteId: 102,
        name: 'ExampleApp',
        domain: 'partner.example.com',
        autoDraftEnabled: false,
        factsCount: 0,
        policyCardsCount: 0,
        factsStaleCount: 0,
        factsLastSyncedAt: null,
      },
    ]);

    expect(overview.jobs).toEqual([
      {
        jobUid: 'job_123',
        siteId: 101,
        siteName: 'CronPulse',
        siteDomain: 'cronpulse.example.com',
        threadId: 500,
        threadSubject: 'Refund request',
        threadChannel: 'email',
        issueId: null,
        issueTitle: null,
        kind: 'draft_reply',
        status: 'failed',
        runtimeMachineName: 'maco-daemon',
        resultDraftId: null,
        resultPrUrl: null,
        resultSummary: null,
        errorMessage: 'upstream timeout for [REDACTED]',
        logTail: 'calling tool with [REDACTED] and [REDACTED]',
        createdAt: jobCreated.toISOString(),
        updatedAt: jobUpdated.toISOString(),
      },
      {
        jobUid: 'job_124',
        siteId: 102,
        siteName: 'ExampleApp',
        siteDomain: 'partner.example.com',
        threadId: 501,
        threadSubject: null,
        threadChannel: 'telegram',
        issueId: null,
        issueTitle: null,
        kind: 'draft_reply',
        status: 'completed',
        runtimeMachineName: null,
        resultDraftId: 77,
        resultPrUrl: null,
        resultSummary: null,
        errorMessage: null,
        logTail: null,
        createdAt: jobCreated.toISOString(),
        updatedAt: jobUpdated.toISOString(),
      },
      {
        jobUid: 'job_125',
        siteId: 101,
        siteName: 'CronPulse',
        siteDomain: 'cronpulse.example.com',
        threadId: null,
        threadSubject: null,
        threadChannel: null,
        issueId: 88,
        issueTitle: 'Broken backlink target',
        kind: 'fix_issue',
        status: 'completed',
        runtimeMachineName: 'maco-daemon',
        resultDraftId: null,
        resultPrUrl: 'https://github.com/arcolabs/cronpulse/pull/12',
        resultSummary: 'Restored 200 redirect with [REDACTED]',
        errorMessage: null,
        logTail: null,
        createdAt: jobCreated.toISOString(),
        updatedAt: jobUpdated.toISOString(),
      },
    ]);

    const allParams = capturedQueries.flatMap((q) => q.params);
    expect(allParams.some((p) => p instanceof Date)).toBe(false);
    expect(capturedQueries.some((q) => q.params.includes('2026-12-08T10:00:00.000Z'))).toBe(true);

    const jsonText = JSON.stringify(overview);
    expect(jsonText).not.toContain('leaseToken');
    expect(jsonText).not.toContain('lease_token');
    expect(jsonText).not.toContain('lease_should_never_leak');
    expect(jsonText).not.toContain('arcops_secret_1234567890');
    expect(jsonText).not.toContain('arcops_secret_err_999');
  });

  test('clamps lower bound to 1 and defaults omitted limit to 20', async () => {
    const low = makeCapturingSelectDb([[], [], []]);
    await listWorkspaceAgentOverview(low.db, { orgId: 'org-low', limit: 0 });
    expect(low.capturedLimits).toEqual([1]);

    const def = makeCapturingSelectDb([[], [], []]);
    await listWorkspaceAgentOverview(def.db, { orgId: 'org-def' });
    expect(def.capturedLimits).toEqual([20]);
  });
});
