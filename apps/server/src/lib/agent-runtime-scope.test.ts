import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';

mock.module('@/db/client', () => ({ db: {} }));

const { isScope, scopeAllows } = await import('@/lib/api-tokens');
const { auth } = await import('@/lib/auth');
const { apiKeyScopeToScope } = await import('@/lib/resolve-api-key');
const { withAuthOrToken } = await import('@/lib/withAuthOrToken');
const { routeHandler: approveDraftRouteHandler } =
  await import('@/routes/api/sites/$id/inbox/threads/$threadId/drafts/$draftId/approve');
const { routeHandler: sendDraftRouteHandler } =
  await import('@/routes/api/sites/$id/inbox/threads/$threadId/drafts/$draftId/send');
const { Route: replyRoute } = await import('@/routes/api/sites/$id/inbox/threads/$threadId/reply');
const { Route: threadDetailRoute } =
  await import('@/routes/api/sites/$id/inbox/threads/$threadId/index');
const { routeHandler: sitesListRouteHandler } = await import('@/routes/api/sites/index');
const { routeHandler: siteDetailRouteHandler } = await import('@/routes/api/sites/$id');
const { routeHandler: paymentsIngestRouteHandler } =
  await import('@/routes/api/sites/$id/payments/ingest');
const { routeHandler: factsPushRouteHandler } = await import('@/routes/api/sites/$id/facts/push');
const { routeHandler: policyPutRouteHandler } =
  await import('@/routes/api/sites/$id/facts/policies/$slug');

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

describe('agent_runtime non-escalating scope isolation', () => {
  const verifySpy = spyOn(auth.api, 'verifyApiKey');

  beforeEach(() => {
    verifySpy.mockReset();
    verifySpy.mockResolvedValue({
      valid: true,
      key: {
        id: 'key_agent_rt_1',
        referenceId: 'org-test-1',
        enabled: true,
        permissions: { arcops: ['agent_runtime'] },
        metadata: null,
      },
    } as any);
  });

  afterAll(() => {
    verifySpy.mockRestore();
  });

  test('scopeAllows enforces zero escalation from agent_runtime to read/write/send', () => {
    expect(isScope('agent_runtime')).toBe(true);
    expect(scopeAllows('agent_runtime', 'agent_runtime')).toBe(true);
    expect(scopeAllows('agent_runtime', 'read')).toBe(false);
    expect(scopeAllows('agent_runtime', 'write')).toBe(false);
    expect(scopeAllows('agent_runtime', 'send')).toBe(false);
    expect(scopeAllows('read', 'agent_runtime')).toBe(false);
    expect(scopeAllows('write', 'agent_runtime')).toBe(false);
    expect(scopeAllows('send', 'agent_runtime')).toBe(false);
  });

  test('apiKeyScopeToScope isolates agent_runtime permissions without escalation', () => {
    expect(apiKeyScopeToScope({ arcops: ['agent_runtime'] })).toBe('agent_runtime');
    expect(apiKeyScopeToScope({ arcops: ['agent_runtime', 'read'] })).toBe('agent_runtime');
    expect(apiKeyScopeToScope({ arcops: ['agent_runtime', 'send'] })).toBe('agent_runtime');
    expect(apiKeyScopeToScope({ arcops: ['read'] })).toBe('read');
    expect(apiKeyScopeToScope({ arcops: ['write'] })).toBe('write');
    expect(apiKeyScopeToScope({ arcops: ['send'] })).toBe('send');
  });

  test('agent_runtime token receives 403 insufficient_scope on drafts/approve, drafts/send, reply, sites, payments, facts/push, and ordinary read routes', async () => {
    const bearer = 'Bearer arcops_agent_runtime_secret';

    // 1. drafts/approve (POST write)
    {
      const { res, out } = makeMockRes();
      await approveDraftRouteHandler(
        {
          method: 'POST',
          url: '/api/sites/1/inbox/threads/10/drafts/20/approve',
          headers: { authorization: bearer },
          query: { id: '1', threadId: '10', draftId: '20' },
          params: { id: '1', threadId: '10', draftId: '20' },
          body: {},
        },
        res,
      );
      expect(out.statusCode).toBe(403);
      expect(out.body?.error?.code).toBe('insufficient_scope');
    }

    // 2. drafts/send (POST send)
    {
      const { res, out } = makeMockRes();
      await sendDraftRouteHandler(
        {
          method: 'POST',
          url: '/api/sites/1/inbox/threads/10/drafts/20/send',
          headers: { authorization: bearer },
          query: { id: '1', threadId: '10', draftId: '20' },
          params: { id: '1', threadId: '10', draftId: '20' },
          body: {},
        },
        res,
      );
      expect(out.statusCode).toBe(403);
      expect(out.body?.error?.code).toBe('insufficient_scope');
    }

    // 3. threads/$threadId/reply (POST send) via Route handler
    {
      const handlers = (replyRoute.options?.server as any)?.handlers;
      const response: Response = await handlers.POST({
        request: new Request('http://localhost/api/sites/1/inbox/threads/10/reply', {
          method: 'POST',
          headers: { authorization: bearer, 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'hello' }),
        }),
        params: { id: '1', threadId: '10' },
      });
      expect(response.status).toBe(403);
      const body = await response.json();
      expect(body.error?.code).toBe('insufficient_scope');
    }

    // 4. sites list & site detail (GET read / PUT write)
    {
      const rList = makeMockRes();
      await sitesListRouteHandler(
        {
          method: 'GET',
          url: '/api/sites',
          headers: { authorization: bearer },
          query: {},
          params: {},
        },
        rList.res,
      );
      expect(rList.out.statusCode).toBe(403);
      expect(rList.out.body?.error?.code).toBe('insufficient_scope');

      const rDetail = makeMockRes();
      await siteDetailRouteHandler(
        {
          method: 'GET',
          url: '/api/sites/1',
          headers: { authorization: bearer },
          query: { id: '1' },
          params: { id: '1' },
        },
        rDetail.res,
      );
      expect(rDetail.out.statusCode).toBe(403);
      expect(rDetail.out.body?.error?.code).toBe('insufficient_scope');
    }

    // 5. payments/ingest (GET read / POST write)
    {
      const { res, out } = makeMockRes();
      await paymentsIngestRouteHandler(
        {
          method: 'POST',
          url: '/api/sites/1/payments/ingest',
          headers: { authorization: bearer },
          query: { id: '1' },
          params: { id: '1' },
          body: {},
        },
        res,
      );
      expect(out.statusCode).toBe(403);
      expect(out.body?.error?.code).toBe('insufficient_scope');
    }

    // 6. ordinary read route: GET /api/sites/1/inbox/threads/10
    {
      const handlers = (threadDetailRoute.options?.server as any)?.handlers;
      const response: Response = await handlers.GET({
        request: new Request('http://localhost/api/sites/1/inbox/threads/10', {
          method: 'GET',
          headers: { authorization: bearer },
        }),
        params: { id: '1', threadId: '10' },
      });
      expect(response.status).toBe(403);
      const body = await response.json();
      expect(body.error?.code).toBe('insufficient_scope');
    }

    // 7. mutating fact routes: POST /facts/push & PUT /facts/policies/$slug
    {
      const rPush = makeMockRes();
      await factsPushRouteHandler(
        {
          method: 'POST',
          url: '/api/sites/1/facts/push',
          headers: { authorization: bearer },
          query: { id: '1' },
          params: { id: '1' },
          body: {},
        },
        rPush.res,
      );
      expect(rPush.out.statusCode).toBe(403);

      const rPolicy = makeMockRes();
      await policyPutRouteHandler(
        {
          method: 'PUT',
          url: '/api/sites/1/facts/policies/refunds',
          headers: { authorization: bearer },
          query: { id: '1', slug: 'refunds' },
          params: { id: '1', slug: 'refunds' },
          body: {},
        },
        rPolicy.res,
      );
      expect(rPolicy.out.statusCode).toBe(403);
    }
  });

  test('withAuthOrToken permits agent_runtime ONLY when allowAgentRuntime: true or requiredScope: agent_runtime', async () => {
    const allowedRuntimeOnly = withAuthOrToken(
      (_req: any, res: any) => res.status(200).json({ ok: true }),
      { requiredScope: 'agent_runtime' },
      { siteInRequestOrgFn: async () => true },
    );
    const r1 = makeMockRes();
    await allowedRuntimeOnly(
      {
        method: 'POST',
        url: '/api/agent/jobs/claim',
        headers: { authorization: 'Bearer runtime_tok' },
        query: {},
        params: {},
      },
      r1.res,
    );
    expect(r1.out.statusCode).toBe(200);

    const allowFlaggedRead = withAuthOrToken(
      (_req: any, res: any) => res.status(200).json({ ok: true }),
      { requiredScope: { GET: 'read' }, allowAgentRuntime: true },
      { siteInRequestOrgFn: async () => true },
    );
    const r2 = makeMockRes();
    await allowFlaggedRead(
      {
        method: 'GET',
        url: '/api/sites/1/facts',
        headers: { authorization: 'Bearer runtime_tok' },
        query: { id: '1' },
        params: { id: '1' },
      },
      r2.res,
    );
    expect(r2.out.statusCode).toBe(200);

    // Interactive read token cannot access requiredScope: 'agent_runtime' route
    verifySpy.mockResolvedValueOnce({
      valid: true,
      key: {
        id: 'key_read_1',
        referenceId: 'org-test-1',
        enabled: true,
        permissions: { arcops: ['read'] },
        metadata: null,
      },
    } as any);
    const r3 = makeMockRes();
    await allowedRuntimeOnly(
      {
        method: 'POST',
        url: '/api/agent/jobs/claim',
        headers: { authorization: 'Bearer read_tok' },
        query: {},
        params: {},
      },
      r3.res,
    );
    expect(r3.out.statusCode).toBe(403);

    // Authenticated browser session cannot invoke requiredScope: 'agent_runtime' routes
    const browserRejected = withAuthOrToken(
      (_req: any, res: any) => res.status(200).json({ ok: true }),
      { requiredScope: 'agent_runtime' },
      {
        siteInRequestOrgFn: async () => true,
        resolveBaSessionFn: async () =>
          ({
            baUserId: 'ba-user-1',
            userId: 1,
            email: 'member@example.com',
            name: 'Member',
            viaSession: true,
          }) as any,
        resolveBaSessionOrgFn: async () => ({
          orgId: 'org-test-1',
          siteConstraint: null,
          source: 'session',
        }),
      },
    );
    const rBrowser = makeMockRes();
    await browserRejected(
      {
        method: 'POST',
        url: '/api/agent/jobs/claim',
        headers: { cookie: 'arcops.session_token=signed' },
        query: {},
        params: {},
      },
      rBrowser.res,
    );
    expect(rBrowser.out.statusCode).toBe(403);
    expect(rBrowser.out.body).toMatchObject({ error: { code: 'agent_runtime_token_required' } });
  });
});
