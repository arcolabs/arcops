import { describe, expect, mock, spyOn, test } from 'bun:test';
import { is, SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

mock.module('@/db/client', () => ({ db: {} }));

const { auth } = await import('@/lib/auth');
const { unconfiguredIntegrationItem } =
  await import('@/lib/integration-control-plane/readback-contract');
const { buildSiteOnboardingChecklist, getSiteOnboardingChecklist } =
  await import('@/lib/site-onboarding');
const { createSiteOnboardingHandler, routeHandler } =
  await import('@/routes/api/sites/$id/onboarding');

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

function makeUnconfiguredItems(siteId: number) {
  return [
    unconfiguredIntegrationItem('email', 'email_send', siteId),
    unconfiguredIntegrationItem('email', 'email_receive', siteId),
    unconfiguredIntegrationItem('google_gsc', 'search_analytics', siteId),
    unconfiguredIntegrationItem('bing_webmaster', 'url_submission', siteId),
    unconfiguredIntegrationItem('github', 'repository_source', siteId),
    unconfiguredIntegrationItem('stripe', 'payments', siteId),
  ];
}

function makeCapturingSelectDb(results: any[][]) {
  const queue = [...results];
  const capturedQueries: Array<{ sql: string; params: unknown[] }> = [];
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
      const promise = Promise.resolve().then(() => result);
      const builder: any = {
        from: () => builder,
        innerJoin: () => builder,
        leftJoin: () => builder,
        where(cond: SQL) {
          if (cond) capturedQueries.push(dialect.sqlToQuery(cond));
          return builder;
        },
        groupBy: () => builder,
        orderBy: () => builder,
        limit: () => builder,
        then: (onFulfilled: any, onRejected: any) => promise.then(onFulfilled, onRejected),
      };
      return builder;
    },
  };

  return { db, capturedQueries, remaining: () => queue.length };
}

describe('buildSiteOnboardingChecklist', () => {
  test('marks fresh site core 1/3 with workspace deep links and separated agent vs human actions', () => {
    const res = buildSiteOnboardingChecklist({
      site: { id: 42, domain: 'acme.dev', name: 'Acme' },
      workspaceSlug: 'acme-inc',
      appOrigin: 'https://arcops.cc/',
      pageviewCount: 0,
      lastPageviewAt: null,
      factSheet: { derived: [], policies: [], has_stale_policies: false },
      integrations: makeUnconfiguredItems(42),
      telegramBots: [],
      onlineRuntimeCount: 0,
      autoDraftEnabled: false,
    });

    expect(res.site).toEqual({
      id: 42,
      domain: 'acme.dev',
      name: 'Acme',
      workspace_slug: 'acme-inc',
      embed_snippet: '<script src="https://arcops.cc/t.js" data-site="42" defer></script>',
    });
    expect(res.summary.core).toEqual({ done: 1, total: 3 });
    expect(res.summary.recommended).toEqual({ done: 0, total: 3 });
    expect(res.summary.optional).toEqual({ done: 0, total: 3 });
    expect(res.summary.core_complete).toBe(false);

    expect(res.summary.next_agent_actions.map((a) => a.key)).toEqual([
      'tracker',
      'facts',
      'support_daemon',
    ]);
    expect(res.summary.next_human_actions.map((a) => a.key)).toEqual([
      'email',
      'stripe',
      'search_console',
      'bing',
      'telegram',
    ]);

    const emailAction = res.summary.next_human_actions.find((a) => a.key === 'email');
    expect(emailAction?.manage_url).toBe(
      'https://arcops.cc/w/acme-inc/sites/42/integrations/email',
    );
    const gscAction = res.summary.next_human_actions.find((a) => a.key === 'search_console');
    expect(gscAction?.manage_url).toBe(
      'https://arcops.cc/w/acme-inc/sites/42/integrations/google-search-console',
    );
    const stripeAction = res.summary.next_human_actions.find((a) => a.key === 'stripe');
    expect(stripeAction?.manage_url).toBe(
      'https://arcops.cc/w/acme-inc/sites/42/integrations/stripe',
    );
  });

  test('detects partial states (stale facts, single-direction email, workspace GSC grant without site link, fallback URLs)', () => {
    const items = makeUnconfiguredItems(7).map((item) => {
      if (item.provider === 'email' && item.capability === 'email_receive') {
        return {
          ...item,
          grant_status: 'active' as const,
          binding_status: 'active' as const,
          effective_route: { source: 'managed' as const, status: 'active' as const },
        };
      }
      if (item.provider === 'google_gsc') {
        return {
          ...item,
          grant_status: 'active' as const,
        };
      }
      return item;
    });

    const res = buildSiteOnboardingChecklist({
      site: { id: 7, domain: 'beta.io', name: 'Beta' },
      workspaceSlug: null,
      appOrigin: 'https://staging.arcops.cc',
      pageviewCount: 18,
      lastPageviewAt: '2026-12-09T05:00:00.000Z',
      factSheet: {
        derived: [
          {
            id: 1,
            slug: 'overview',
            path: '/facts/overview',
            title: 'Overview',
            body_md: 'Beta app',
            frontmatter: null,
            source_commit_sha: 'abc123',
            stale_after: null,
            is_stale: false,
            version: 1,
            updated_at: '2026-12-09T04:00:00.000Z',
          },
        ],
        policies: [],
        has_stale_policies: true,
      },
      integrations: items,
      telegramBots: [{ id: 1, botUsername: 'beta_bot', status: 'paused', lastError: null }],
      onlineRuntimeCount: 1,
      autoDraftEnabled: false,
    });

    const byKey = new Map(res.pillars.map((p) => [p.key, p]));
    expect(byKey.get('tracker')?.status).toBe('done');
    expect(byKey.get('facts')?.status).toBe('needs_attention');
    expect(byKey.get('email')?.status).toBe('needs_attention');
    expect(byKey.get('email')?.manage_url).toBe(
      'https://staging.arcops.cc/sites/7/integrations/email',
    );
    expect(byKey.get('search_console')?.status).toBe('needs_attention');
    expect(byKey.get('search_console')?.human_steps[2]).toContain('Select and link');
    expect(byKey.get('telegram')?.status).toBe('needs_attention');
    expect(byKey.get('support_daemon')?.status).toBe('needs_attention');
    expect(res.summary.core).toEqual({ done: 2, total: 3 });
    expect(res.summary.core_complete).toBe(false);
  });

  test('reports all pillars done when core, recommended, and optional integrations are active', () => {
    const activeItems = makeUnconfiguredItems(9).map((item) => ({
      ...item,
      grant_status: 'active' as const,
      binding_status: 'active' as const,
      effective_route: { source: 'managed' as const, status: 'active' as const },
    }));

    const res = buildSiteOnboardingChecklist({
      site: { id: 9, domain: 'gamma.ai', name: 'Gamma' },
      workspaceSlug: 'gamma',
      appOrigin: 'https://arcops.cc',
      pageviewCount: 512,
      lastPageviewAt: '2026-12-09T06:00:00.000Z',
      factSheet: {
        derived: [
          {
            id: 1,
            slug: 'overview',
            path: '/facts/overview',
            title: 'Overview',
            body_md: 'Gamma app',
            frontmatter: null,
            source_commit_sha: 'def456',
            stale_after: null,
            is_stale: false,
            version: 1,
            updated_at: '2026-12-09T04:00:00.000Z',
          },
        ],
        policies: [],
        has_stale_policies: false,
      },
      integrations: activeItems,
      telegramBots: [
        { id: 1, botUsername: '@gamma_support_bot', status: 'active', lastError: null },
      ],
      onlineRuntimeCount: 2,
      autoDraftEnabled: true,
    });

    expect(res.summary.core).toEqual({ done: 3, total: 3 });
    expect(res.summary.recommended).toEqual({ done: 3, total: 3 });
    expect(res.summary.optional).toEqual({ done: 3, total: 3 });
    expect(res.summary.core_complete).toBe(true);
    expect(res.summary.next_agent_actions).toEqual([]);
    expect(res.summary.next_human_actions).toEqual([]);
  });
});

describe('getSiteOnboardingChecklist', () => {
  test('queries site-scoped stats safely with PgDialect and builds checklist', async () => {
    const now = new Date();
    const { db, capturedQueries, remaining } = makeCapturingSelectDb([
      [{ id: 15, domain: 'partner.example.com', name: 'ExampleApp', orgId: 'org-1' }],
      [{ slug: 'arco-labs' }],
      [{ count: '124', lastAt: now }],
      [],
      [{ id: 1, status: 'online', lastHeartbeatAt: now }],
      [{ enabledWorkflowsJson: { auto_draft_on_inbound: true } }],
    ]);

    const res = await getSiteOnboardingChecklist(db, {
      orgId: 'org-1',
      siteId: 15,
      appOrigin: 'https://arcops.cc',
      listIntegrationsFn: async () => ({ items: makeUnconfiguredItems(15) }),
      getFactSheetFn: async () => ({ derived: [], policies: [], has_stale_policies: false }),
    });

    expect(remaining()).toBe(0);
    expect(capturedQueries.length).toBeGreaterThan(0);
    expect(res?.site.workspace_slug).toBe('arco-labs');
    expect(res?.pillars.find((p) => p.key === 'tracker')?.status).toBe('done');
    expect(res?.pillars.find((p) => p.key === 'support_daemon')?.status).toBe('done');
  });

  test('returns null when site is missing in org', async () => {
    const { db } = makeCapturingSelectDb([[]]);
    const res = await getSiteOnboardingChecklist(db, { orgId: 'org-1', siteId: 999 });
    expect(res).toBeNull();
  });
});

describe('GET /api/sites/$id/onboarding handler', () => {
  test('rejects non-GET with 405 and invalid siteId with 400', async () => {
    const handler = createSiteOnboardingHandler({
      withTenantFn: async (_req: any, _res: any, fn: any) =>
        fn({ orgId: 'org-1', assertSiteInOrg: async () => {} } as any),
      getChecklistFn: async () => null,
    });

    const postRes = makeMockRes();
    await handler({ method: 'POST', query: { id: '1' }, headers: {} }, postRes.res);
    expect(postRes.out.statusCode).toBe(405);
    expect(postRes.out.headers.allow).toBe('GET');

    const badIdRes = makeMockRes();
    await handler({ method: 'GET', query: { id: 'abc' }, headers: {} }, badIdRes.res);
    expect(badIdRes.out.statusCode).toBe(400);
    expect(badIdRes.out.body?.error?.code).toBe('invalid_site_id');
  });

  test('enforces auth and returns 401 when unauthenticated', async () => {
    const sessionSpy = spyOn(auth.api, 'getSession').mockResolvedValue(null as any);
    try {
      const unauth = makeMockRes();
      await routeHandler(
        { method: 'GET', url: '/api/sites/15/onboarding', headers: {}, query: { id: '15' } },
        unauth.res,
      );
      expect(unauth.out.statusCode).toBe(401);
    } finally {
      sessionSpy.mockRestore();
    }
  });
});
