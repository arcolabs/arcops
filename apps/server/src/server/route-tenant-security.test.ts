// End-to-end cross-tenant route security regression suite.
//
// Exercises the three defense-in-depth layers against case-sensitivity,
// percent-encoding, and repeated-slash bypass vectors:
//   Layer A: pre-router apiPathGuardResponse (installed in src/server.ts before appFetch)
//   Layer B: normalized auth pathname & site-target resolution in withAuth / withAuthOrToken
//   Layer C: handler-level org checks in real routes (sites/$id.ts, customers,
//            inbox/threads, agent-policy, analytics/overview, sites/$id/stripe, defineSiteRoute)

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';

const dialect = new PgDialect();

type DbState = {
  siteOrgById: Map<number, string>;
  executedQueries: string[];
  selectQueries: string[];
  updateQueries: string[];
  deleteQueries: string[];
  baSession: any;
  baMembership: any;
  verifyApiKey: (args: any) => Promise<any>;
};

const state: DbState = {
  siteOrgById: new Map([
    [1, 'org-a'],
    [2, 'org-b'],
  ]),
  executedQueries: [],
  selectQueries: [],
  updateQueries: [],
  deleteQueries: [],
  baSession: null,
  baMembership: null,
  verifyApiKey: async () => ({ valid: false, error: { message: 'invalid' }, key: null }),
};

function renderSql(q: any): string {
  try {
    return dialect.sqlToQuery(q).sql;
  } catch {
    return String(q);
  }
}

function renderParams(q: any): unknown[] {
  try {
    return dialect.sqlToQuery(q).params;
  } catch {
    return [];
  }
}

function mockSiteRow(id: number, orgId: string) {
  return {
    id,
    orgId,
    name: `Site ${id}`,
    domain: `site${id}.example.com`,
    allowedOrigins: null,
    archivedAt: null,
    createdAt: new Date(),
    stripeSecretKey: null,
    stripeSecretKeyCiphertextKeyId: null,
    stripeSecretKeyCredentialVersion: 0,
    stripeWebhookSecret: null,
    stripeWebhookSecretCiphertextKeyId: null,
    stripeWebhookSecretCredentialVersion: 0,
    larkWebhookUrl: null,
    larkWebhookUrlCiphertextKeyId: null,
    larkWebhookUrlCredentialVersion: 0,
    cfEmailAccountId: null,
    cfEmailTokenEncrypted: null,
    cfEmailTokenCiphertextKeyId: null,
    cfEmailTokenCredentialVersion: 0,
    stripeBackfillStatus: null,
    stripeBackfillProgress: 0,
    stripeLastReconciledAt: null,
    stripeAppAliasesJson: null,
  };
}

mock.module('@/db/client', () => ({
  db: {
    execute: async (q: any) => {
      const sqlStr = renderSql(q);
      const params = renderParams(q);
      state.executedQueries.push(sqlStr);
      if (/SELECT\s+org_id\s+FROM\s+sites\s+WHERE\s+id\s*=/i.test(sqlStr)) {
        const siteId = Number(params[0]);
        const orgId = state.siteOrgById.get(siteId);
        return orgId ? [{ org_id: orgId }] : [];
      }
      return [];
    },
    select: () => ({
      from: () => ({
        where: async (cond: any) => {
          const sqlStr = renderSql(cond);
          const params = renderParams(cond);
          state.selectQueries.push(sqlStr);
          // Match sites lookup scoped by id (+ optional org_id)
          if (
            params.length >= 2 &&
            typeof params[0] === 'number' &&
            typeof params[1] === 'string'
          ) {
            const siteId = params[0];
            const orgId = params[1];
            const actualOrg = state.siteOrgById.get(siteId);
            return actualOrg === orgId ? [mockSiteRow(siteId, actualOrg)] : [];
          }
          if (params.length === 1 && typeof params[0] === 'number') {
            const siteId = params[0];
            const actualOrg = state.siteOrgById.get(siteId);
            return actualOrg ? [mockSiteRow(siteId, actualOrg)] : [];
          }
          return [];
        },
      }),
    }),
    update: () => ({
      set: () => ({
        where: (cond: any) => {
          const sqlStr = renderSql(cond);
          state.updateQueries.push(sqlStr);
          const result: any = Promise.resolve([]);
          result.returning = async () => [];
          return result;
        },
      }),
    }),
    delete: () => ({
      where: async (cond: any) => {
        const sqlStr = renderSql(cond);
        state.deleteQueries.push(sqlStr);
        return [];
      },
    }),
    insert: () => ({
      values: () => ({ returning: async () => [] }),
    }),
  },
}));

mock.module('@/lib/auth', () => ({
  auth: {
    api: {
      getSession: async () => state.baSession,
      verifyApiKey: (args: any) => state.verifyApiKey(args),
    },
  },
  baUserMapToLegacy: async () => 101,
  legacyUserMapToBa: async () => 'ba-user-a',
  resolveBaUserOrgMembership: async () => state.baMembership,
  API_KEY_SCOPES: {
    read: { arcops: ['read'] },
    write: { arcops: ['read', 'write'] },
    send: { arcops: ['read', 'write', 'send'] },
  },
  scopeCeilingForRole: (role: string | null | undefined) =>
    role === 'owner' || role === 'admin' ? 'send' : 'read',
  listOrgApiKeys: async () => [],
  revokeOrgApiKey: async () => true,
}));

const { apiPathGuardResponse } = await import('@/server/api-path-guard');
const { runNextHandler } = await import('@/server/next-shim');
const { routeHandler: siteDetailHandler } = await import('@/routes/api/sites/$id');
const { Route: customersRoute } = await import('@/routes/api/sites/$id/customers/index');
const { Route: inboxThreadsRoute } = await import('@/routes/api/sites/$id/inbox/threads/index');
const { Route: agentPolicyRoute } = await import('@/routes/api/sites/$id/agent-policy');
const { Route: analyticsOverviewRoute } = await import('@/routes/api/analytics/$siteId/overview');
const { Route: stripeRoute } = await import('@/routes/api/sites/$id/stripe');
const { Route: integrationsRoute } = await import('@/routes/api/integrations/index');
const { defineSiteRoute } = await import('@/lib/site-route');

const ORG_A_SESSION = {
  user: { id: 'ba-user-a', email: 'owner-a@example.com', name: 'Owner A' },
  session: { activeOrganizationId: 'org-a' },
};

beforeEach(() => {
  state.siteOrgById = new Map([
    [1, 'org-a'],
    [2, 'org-b'],
  ]);
  state.executedQueries = [];
  state.selectQueries = [];
  state.updateQueries = [];
  state.deleteQueries = [];
  state.baSession = ORG_A_SESSION;
  state.baMembership = { orgId: 'org-a', role: 'owner' };
  state.verifyApiKey = async () => ({
    valid: true,
    error: null,
    key: {
      id: 'key-org-a',
      referenceId: 'org-a',
      enabled: true,
      permissions: { arcops: ['read', 'write'] },
      metadata: null,
    },
  });
});

function resetAuthMocks() {
  state.baSession = null;
  state.baMembership = null;
  state.verifyApiKey = async () => ({ valid: false, error: { message: 'invalid' }, key: null });
}

afterEach(resetAuthMocks);
afterAll(resetAuthMocks);

describe('Layer A (pre-router guard in server.ts) blocks bypass paths before dispatch', () => {
  const vectors: Array<{ method: string; url: string; expectedStatus: number; code: string }> = [
    {
      method: 'GET',
      url: 'https://arcops.cc/api/Sites/2/customers',
      expectedStatus: 404,
      code: 'not_found',
    },
    {
      method: 'GET',
      url: 'https://arcops.cc/api/%73ites/2',
      expectedStatus: 404,
      code: 'not_found',
    },
    {
      method: 'GET',
      url: 'https://arcops.cc/api/%53ites/2',
      expectedStatus: 404,
      code: 'not_found',
    },
    {
      method: 'GET',
      url: 'https://arcops.cc/api//sites/2',
      expectedStatus: 400,
      code: 'bad_request',
    },
    {
      method: 'PATCH',
      url: 'https://arcops.cc/api/Sites/2',
      expectedStatus: 404,
      code: 'not_found',
    },
    {
      method: 'DELETE',
      url: 'https://arcops.cc/api/Sites/2',
      expectedStatus: 404,
      code: 'not_found',
    },
    {
      method: 'GET',
      url: 'https://arcops.cc/api/Analytics/2/overview',
      expectedStatus: 404,
      code: 'not_found',
    },
    {
      method: 'GET',
      url: 'https://arcops.cc/api/Integrations?site_id=2',
      expectedStatus: 404,
      code: 'not_found',
    },
  ];

  for (const v of vectors) {
    test(`${v.method} ${new URL(v.url).pathname}${new URL(v.url).search} -> ${v.expectedStatus} ${v.code}`, async () => {
      const req = new Request(v.url, { method: v.method });
      const res = apiPathGuardResponse(req);
      expect(res).not.toBeNull();
      expect(res!.status).toBe(v.expectedStatus);
      const body = await res!.json();
      expect(body.error.code).toBe(v.code);
    });
  }
});

describe('Layer B + Layer C: real route handlers block cross-org access even when invoked directly with bypass URLs', () => {
  test('GET/PATCH/DELETE /api/sites/$id rejects org-a accessing org-b site 2 under every URL variant and never mutates DB', async () => {
    const cases = [
      { method: 'GET', url: 'https://arcops.cc/api/Sites/2' },
      { method: 'GET', url: 'https://arcops.cc/api/%73ites/2' },
      { method: 'GET', url: 'https://arcops.cc/api/%53ites/2' },
      { method: 'GET', url: 'https://arcops.cc/api//sites/2' },
      {
        method: 'PATCH',
        url: 'https://arcops.cc/api/Sites/2',
        body: JSON.stringify({ name: 'pwned' }),
      },
      { method: 'DELETE', url: 'https://arcops.cc/api/Sites/2' },
      { method: 'DELETE', url: 'https://arcops.cc/api/%73ites/2' },
    ];

    for (const c of cases) {
      state.updateQueries = [];
      state.deleteQueries = [];
      const res = await runNextHandler(
        siteDetailHandler,
        new Request(c.url, {
          method: c.method,
          headers: {
            host: 'arcops.cc',
            origin: 'https://arcops.cc',
            ...(c.body ? { 'content-type': 'application/json' } : {}),
          },
          body: c.body,
        }),
        { id: '2' },
      );
      expect(res.status, `${c.method} ${c.url}`).toBe(404);
      const body = await res.json();
      expect(body.error.code).toBe('site_not_found');
      expect(state.updateQueries).toHaveLength(0);
      expect(state.deleteQueries).toHaveLength(0);
    }
  });

  test('sites/$id.ts scopes SELECT/UPDATE/DELETE queries with sites.orgId for own-org site 1', async () => {
    const patchRes = await runNextHandler(
      siteDetailHandler,
      new Request('https://arcops.cc/api/sites/1', {
        method: 'PATCH',
        headers: {
          host: 'arcops.cc',
          origin: 'https://arcops.cc',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name: 'Updated Name' }),
      }),
      { id: '1' },
    );
    expect(patchRes.status).toBe(200);
    expect(state.selectQueries.length).toBeGreaterThan(0);
    for (const q of state.selectQueries) {
      expect(q).toContain('"org_id"');
    }
    expect(state.updateQueries.length).toBeGreaterThan(0);
    for (const q of state.updateQueries) {
      expect(q).toContain('"org_id"');
    }

    state.deleteQueries = [];
    const delRes = await runNextHandler(
      siteDetailHandler,
      new Request('https://arcops.cc/api/sites/1', {
        method: 'DELETE',
        headers: { host: 'arcops.cc', origin: 'https://arcops.cc' },
      }),
      { id: '1' },
    );
    expect(delRes.status).toBe(200);
    expect(state.deleteQueries.length).toBe(1);
    expect(state.deleteQueries[0]).toContain('"org_id"');
  });

  test('real route handlers reject org-a accessing org-b site 2 via bypass URLs (customers, inbox/threads, agent-policy, analytics/overview, stripe, integrations)', async () => {
    const customersGet = (customersRoute.options?.server as any).handlers.GET;
    const threadsGet = (inboxThreadsRoute.options?.server as any).handlers.GET;
    const policyGet = (agentPolicyRoute.options?.server as any).handlers.GET;
    const overviewGet = (analyticsOverviewRoute.options?.server as any).handlers.GET;
    const stripeGet = (stripeRoute.options?.server as any).handlers.GET;
    const integrationsGet = (integrationsRoute.options?.server as any).handlers.GET;

    const checks: Array<{ label: string; run: () => Promise<Response> }> = [
      {
        label: 'GET /api/Sites/2/customers (session)',
        run: () =>
          customersGet({
            request: new Request('https://arcops.cc/api/Sites/2/customers', {
              headers: { host: 'arcops.cc' },
            }),
            params: { id: '2' },
          }),
      },
      {
        label: 'GET /api/%73ites/2/customers (api key)',
        run: () =>
          customersGet({
            request: new Request('https://arcops.cc/api/%73ites/2/customers', {
              headers: { authorization: 'Bearer ba_org_a_key' },
            }),
            params: { id: '2' },
          }),
      },
      {
        label: 'GET /api/%53ites/2/inbox/threads',
        run: () =>
          threadsGet({
            request: new Request('https://arcops.cc/api/%53ites/2/inbox/threads', {
              headers: { host: 'arcops.cc' },
            }),
            params: { id: '2' },
          }),
      },
      {
        label: 'GET /api//sites/2/agent-policy',
        run: () =>
          policyGet({
            request: new Request('https://arcops.cc/api//sites/2/agent-policy', {
              headers: { host: 'arcops.cc' },
            }),
            params: { id: '2' },
          }),
      },
      {
        label: 'GET /api/Analytics/2/overview',
        run: () =>
          overviewGet({
            request: new Request('https://arcops.cc/api/Analytics/2/overview', {
              headers: { host: 'arcops.cc' },
            }),
            params: { siteId: '2' },
          }),
      },
      {
        label: 'GET /api/Sites/2/stripe',
        run: () =>
          stripeGet({
            request: new Request('https://arcops.cc/api/Sites/2/stripe', {
              headers: { host: 'arcops.cc' },
            }),
            params: { id: '2' },
          }),
      },
      {
        label: 'GET /api/Integrations?site_id=2',
        run: () =>
          integrationsGet({
            request: new Request('https://arcops.cc/api/Integrations?site_id=2', {
              headers: { host: 'arcops.cc' },
            }),
            params: {},
          }),
      },
    ];

    for (const check of checks) {
      const res = await check.run();
      expect(res.status, check.label).toBe(404);
      const body = await res.json();
      expect(body.error.code, check.label).toBe('site_not_found');
    }
  });

  test('defineSiteRoute blocks cross-org site 2 under bypass URLs', async () => {
    let executed = false;
    const handler = defineSiteRoute({
      GET: {
        handler: async ({ res }) => {
          executed = true;
          return res.status(200).json({ ok: true });
        },
      },
    });
    const res = await runNextHandler(
      handler,
      new Request('https://arcops.cc/api/Sites/2/learned-rules', {
        headers: { host: 'arcops.cc' },
      }),
      { id: '2' },
    );
    expect(res.status).toBe(404);
    expect(executed).toBe(false);
  });
});
