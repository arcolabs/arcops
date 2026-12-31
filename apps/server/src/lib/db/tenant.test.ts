// Fail-closed tenant boundary tests (S6 rework / Gate violation #1).
//
// Proves the two properties the Gate review flagged as missing:
//   1. A pre-M2/M3 deployment (tenant table/column absent) raises 42P01/42703
//      from ANY repository verb - not just TenantDB construction - and that
//      error is translated to a structured 503 `tenant_bootstrap_pending`,
//      never escaping to next-shim's bare 500.
//   2. The write path (createSite) translates 42703 (sites.org_id absent
//      pre-0020) the same way.
//
// `@/db/client` is mocked (it throws at import without DATABASE_URL, and we
// need to inject schema-missing errors). The real runNextHandler shim and the
// real route handlers (overviewHandler / sitesHandler, exported pre-auth) are
// exercised end-to-end, so this proves the actual response a client sees.
import { describe, it, expect, mock, beforeEach, afterAll } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';

// Mutable behavior the mocked db delegates to. Reconfigured per test so one
// mock.module registration covers every case.
const behavior = {
  execute: async (_q: unknown): Promise<unknown[]> => [{ org_id: 'org-test-1' }],
  insert: (_t: unknown) => ({
    values: (_v: unknown) => ({ returning: async () => [] as unknown[] }),
  }),
  // Drizzle transaction (moveSiteToOrg): hand the callback a tx whose execute
  // delegates to the same queue, so tests script tx statements in order.
  transaction: async (fn: any) => fn({ execute: (q: unknown) => behavior.execute(q) }),
  // S7 dual-read resolver deps (resolve-api-key.test cases merged here so the
  // whole suite shares one mock registry - bun runs every test file in one
  // process, and a second file mocking @/lib/db/tenant would leak into this one).
  verifyToken: async (_t: string): Promise<any> => null,
  verifyApiKey: async (_b: any): Promise<any> => ({
    valid: false,
    error: { message: 'x' },
    key: null,
  }),
  // M3 identity bridge (site move route): default unmapped (fail-closed).
  legacyUserMapToBa: async (_id: number): Promise<string | null> => null,
  baUserMapToLegacy: async (_id: string): Promise<number | null> => null,
  // KEH-172 BA-session api-keys route deps. Mocked here (not the real auth.ts
  // helpers) so the route is exercised end-to-end through the real withBaSession
  // wrapper + shim without a live DB / Better Auth instance. baSession is what
  // auth.api.getSession returns (null = no session -> 401).
  baSession: null as any,
  createApiKey: async (_args: any): Promise<any> => ({
    id: 'key-1',
    name: 'n',
    prefix: 'p',
    start: 'st',
    key: 'plaintext-key',
    enabled: true,
    expiresAt: null,
    createdAt: new Date(),
    referenceId: 'org-1',
  }),
  baMembership: null as any,
  listOrgApiKeys: async (_orgId: string): Promise<any[]> => [],
  revokeOrgApiKey: async (_orgId: string, _keyId: string): Promise<boolean> => true,
};

mock.module('@/db/client', () => ({
  db: {
    execute: (q: unknown) => behavior.execute(q),
    insert: (t: unknown) => behavior.insert(t),
    transaction: (fn: any) => behavior.transaction(fn),
  },
}));

// S7 dual-read resolver deps. Registered BEFORE the route imports below so that
// resolve-api-key.ts (pulled in transitively by overview.ts -> withAuthOrToken)
// binds to these mocks at module load.
mock.module('@/lib/api-tokens', () => ({
  verifyToken: (t: string) => behavior.verifyToken(t),
  scopeAllows: (have: string, need: string) => {
    const order: Record<string, number> = { read: 0, write: 1, send: 2 };
    return order[have] >= order[need];
  },
  isScope: (s: string) => s === 'read' || s === 'write' || s === 'send' || s === 'agent_runtime',
}));
mock.module('@/lib/auth', () => ({
  auth: {
    api: {
      verifyApiKey: (b: any) => behavior.verifyApiKey(b),
      // KEH-172: BA-session api-keys route. getSession returns the behavior-
      // controlled session (null -> withBaSession 401s).
      getSession: (_args: any) => behavior.baSession,
      createApiKey: (args: any) => behavior.createApiKey(args),
    },
  },
  legacyUserMapToBa: (id: number) => behavior.legacyUserMapToBa(id),
  baUserMapToLegacy: (id: string) => behavior.baUserMapToLegacy(id),
  API_KEY_SCOPES: {
    read: { arcops: ['read'] },
    write: { arcops: ['read', 'write'] },
    send: { arcops: ['read', 'write', 'send'] },
  },
  // KEH-172 route helpers (mocked - real ones need a live DB).
  resolveBaUserOrgMembership: (_uid: string, _orgId?: string | null) => behavior.baMembership,
  scopeCeilingForRole: (role: string | null | undefined) =>
    role === 'owner' || role === 'admin' ? 'send' : 'read',
  listOrgApiKeys: (orgId: string) => behavior.listOrgApiKeys(orgId),
  revokeOrgApiKey: (orgId: string, keyId: string) => behavior.revokeOrgApiKey(orgId, keyId),
}));

const { TenantDB, TenantError, withTenant, legacyTokenOrgId } = await import('@/lib/db/tenant');
const { runNextHandler } = await import('@/server/next-shim');
const { overviewHandler } = await import('@/routes/api/overview');
const { sitesHandler } = await import('@/routes/api/sites/index');
const { moveSiteHandler } = await import('@/routes/api/sites/$id/move');
// KEH-172: BA-session api-keys issuance + management routes (real handlers,
// real withBaSession wrapper + shim; auth.ts deps are mocked above).
const { routeHandler: apiKeysHandler } = await import('@/routes/api/auth/api-keys/index');
const { routeHandler: apiKeyRevokeHandler } = await import('@/routes/api/auth/api-keys/$id');
const { withAuth } = await import('@/lib/withAuth');
const { withAuthOrToken } = await import('@/lib/withAuthOrToken');
const {
  resolveApiKey,
  apiKeyScopeToScope,
  siteConstraintAllows,
  extractSiteIdFromRequest,
  normalizeAuthPathname,
  InvalidAuthPathnameError,
  resolveRequestSiteTarget,
} = await import('@/lib/resolve-api-key');
const { defineSiteRoute } = await import('@/lib/site-route');

// Postgres "undefined_table" / "undefined_column" error shapes.
function pgError(code: string, message: string): Error {
  const e = new Error(message);
  (e as any).code = code;
  return e;
}

function schemaMissingTable(): Error {
  return pgError('42P01', 'relation "sites" does not exist');
}
function schemaMissingColumn(): Error {
  return pgError('42703', 'column "org_id" of relation "sites" does not exist');
}

// Drive resolveOrgId to succeed (exactly one org binding) so the test reaches
// the repository verb - isolating the repo-call boundary, which is the point.
function orgResolvedThen(verbBehavior: () => Promise<unknown[]>) {
  let executeCalls = 0;
  behavior.execute = async () => {
    executeCalls++;
    if (executeCalls === 1) return [{ org_id: 'org-test-1' }];
    return verbBehavior();
  };
}

// Wrap a pre-auth handler with a stub user so withTenant can resolve the org,
// then run it through the REAL shim with a fetch Request.
async function invoke(
  handler: (req: any, res: any) => unknown,
  init: { method: string; body?: unknown },
): Promise<{ status: number; body: any }> {
  const wrapped = async (req: any, res: any) => {
    req.user = { userId: 1, email: 'kai@arcolabs.test', name: null, viaToken: null };
    return handler(req, res);
  };
  const request = new Request('http://localhost/api/x', {
    method: init.method,
    headers: init.body != null ? { 'content-type': 'application/json' } : {},
    body: init.body != null ? JSON.stringify(init.body) : undefined,
  });
  const response = await runNextHandler(wrapped, request, {});
  // The shim returns a body-less Response for bare 500s (new Response(null,
  // { status: 500 })), so parse defensively.
  const text = await response.text();
  const body = text ? JSON.parse(text) : null;
  return { status: response.status, body };
}

beforeEach(() => {
  // Reset to the benign default between tests.
  behavior.execute = async () => [{ org_id: 'org-test-1' }];
  behavior.insert = () => ({ values: () => ({ returning: async () => [] as unknown[] }) });
  behavior.verifyToken = async () => null;
  behavior.verifyApiKey = async () => ({ valid: false, error: { message: 'x' }, key: null });
  behavior.legacyUserMapToBa = async () => null;
  behavior.baUserMapToLegacy = async () => null;
  // KEH-172 BA-session api-keys defaults.
  behavior.baSession = null;
  behavior.createApiKey = async () => ({
    id: 'key-1',
    name: 'n',
    prefix: 'p',
    start: 'st',
    key: 'plaintext-key',
    enabled: true,
    expiresAt: null,
    createdAt: new Date(),
    referenceId: 'org-1',
  });
  behavior.baMembership = null;
  behavior.listOrgApiKeys = async () => [];
  behavior.revokeOrgApiKey = async () => true;
});

afterAll(() => {
  behavior.baSession = null;
  behavior.baMembership = null;
  behavior.verifyToken = async () => null;
  behavior.verifyApiKey = async () => ({ valid: false, error: { message: 'x' }, key: null });
});

describe('TenantDB schema-drift translation', () => {
  it('translates 42P01 (table missing) on a read verb to 503 tenant_bootstrap_pending', async () => {
    const tdb = TenantDB.forOrg('org-test-1');
    behavior.execute = async () => {
      throw schemaMissingTable();
    };
    await expect(tdb.overviewSites()).rejects.toMatchObject({
      httpStatus: 503,
      code: 'tenant_bootstrap_pending',
    });
  });

  it('translates 42703 (column missing) on a read verb to 503 tenant_bootstrap_pending', async () => {
    const tdb = TenantDB.forOrg('org-test-1');
    behavior.execute = async () => {
      throw schemaMissingColumn();
    };
    await expect(tdb.overviewSites()).rejects.toMatchObject({
      httpStatus: 503,
      code: 'tenant_bootstrap_pending',
    });
  });

  it('translates 42703 on createSite (write path) to 503 tenant_bootstrap_pending', async () => {
    const tdb = TenantDB.forOrg('org-test-1');
    behavior.insert = () => ({
      values: () => ({
        returning: async () => {
          throw schemaMissingColumn();
        },
      }),
    });
    await expect(tdb.createSite({ domain: 'x.com', name: 'X', userId: 1 })).rejects.toMatchObject({
      httpStatus: 503,
      code: 'tenant_bootstrap_pending',
    });
  });

  it('does NOT mask non-schema errors (a plain failure still throws through)', async () => {
    const tdb = TenantDB.forOrg('org-test-1');
    behavior.execute = async () => {
      throw new Error('connection terminated unexpectedly');
    };
    await expect(tdb.overviewSites()).rejects.toThrow('connection terminated unexpectedly');
  });
});

describe('withTenant boundary through the real shim (runNextHandler)', () => {
  it('GET /api/overview returns structured 503 (not bare 500) when the sites table is missing', async () => {
    // resolveOrgId succeeds; overviewSites (2nd execute) raises 42P01.
    orgResolvedThen(async () => {
      throw schemaMissingTable();
    });
    const { status, body } = await invoke(overviewHandler, { method: 'GET' });
    expect(status).toBe(503);
    expect(body.error.code).toBe('tenant_bootstrap_pending');
  });

  it('GET /api/sites returns structured 503 when the sites table is missing', async () => {
    orgResolvedThen(async () => {
      throw schemaMissingTable();
    });
    const { status, body } = await invoke(sitesHandler, { method: 'GET' });
    expect(status).toBe(503);
    expect(body.error.code).toBe('tenant_bootstrap_pending');
  });

  it('POST /api/sites (write path) returns structured 503 when sites.org_id is missing', async () => {
    // resolveOrgId succeeds; createSite's insert raises 42703.
    orgResolvedThen(async () => [{ org_id: 'org-test-1' }]);
    behavior.insert = () => ({
      values: () => ({
        returning: async () => {
          throw schemaMissingColumn();
        },
      }),
    });
    const { status, body } = await invoke(sitesHandler, {
      method: 'POST',
      body: { domain: 'x.com', name: 'X' },
    });
    expect(status).toBe(503);
    expect(body.error.code).toBe('tenant_bootstrap_pending');
  });

  it('POST /api/sites returns 409 when Postgres reports a unique-domain conflict', async () => {
    orgResolvedThen(async () => [{ org_id: 'org-test-1' }]);
    behavior.insert = () => ({
      values: () => ({
        returning: async () => {
          const conflict = pgError(
            '23505',
            'duplicate key value violates constraint "sites_org_domain_uq"',
          );
          (conflict as any).constraint_name = 'sites_org_domain_uq';
          throw new Error('Failed query: insert into sites', { cause: conflict });
        },
      }),
    });
    const { status, body } = await invoke(sitesHandler, {
      method: 'POST',
      body: { domain: 'cronpulse.example.com', name: 'cronpulse' },
    });
    expect(status).toBe(409);
    expect(body.error).toBe('Site with this domain already exists');
  });

  it('returns 401 tenant_unbound when the actor has no org binding (fail-closed, not wide-open)', async () => {
    // legacy_token_org exists but has zero rows for this user.
    behavior.execute = async () => [];
    const { status, body } = await invoke(overviewHandler, { method: 'GET' });
    expect(status).toBe(401);
    expect(body.error.code).toBe('tenant_unbound');
  });

  it('returns 503 when legacy_token_org itself is missing (pre-0021, resolveOrgId path)', async () => {
    // The FIRST execute (resolveOrgId) raises 42P01.
    behavior.execute = async () => {
      throw schemaMissingTable();
    };
    const { status, body } = await invoke(overviewHandler, { method: 'GET' });
    expect(status).toBe(503);
    expect(body.error.code).toBe('tenant_bootstrap_pending');
  });

  it('lets an unexpected non-tenant error surface as 500 (boundary is selective, not a catch-all)', async () => {
    orgResolvedThen(async () => {
      throw new Error('boom: connection terminated');
    });
    const { status } = await invoke(overviewHandler, { method: 'GET' });
    expect(status).toBe(500);
  });
});

describe('withTenant (unit)', () => {
  it('catches a TenantError raised inside fn and writes the structured response', async () => {
    const captured: { status?: number; body?: any } = {};
    const res: any = {
      statusCode: 200,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(body: any) {
        captured.status = this.statusCode;
        captured.body = body;
      },
      setHeader() {
        return this;
      },
    };
    await withTenant({ user: { userId: 1 } }, res, async () => {
      throw new TenantError(503, 'tenant_bootstrap_pending', 'migrated pending');
    });
    expect(captured.status).toBe(503);
    expect(captured.body.error.code).toBe('tenant_bootstrap_pending');
  });
});

describe('legacyTokenOrgId (§1.2.3 exactly-one binding)', () => {
  it('returns the org_id when exactly one row exists', async () => {
    behavior.execute = async () => [{ org_id: 'arco-labs' }];
    expect(await legacyTokenOrgId(42)).toBe('arco-labs');
  });

  it('returns null when zero rows exist (fail-closed)', async () => {
    behavior.execute = async () => [];
    expect(await legacyTokenOrgId(42)).toBeNull();
  });

  it('returns null when multiple rows exist (fail-closed, never guess)', async () => {
    behavior.execute = async () => [{ org_id: 'a' }, { org_id: 'b' }];
    expect(await legacyTokenOrgId(42)).toBeNull();
  });

  it('translates schema drift (42P01) to TenantError(503), not a bare throw', async () => {
    behavior.execute = async () => {
      throw schemaMissingTable();
    };
    await expect(legacyTokenOrgId(42)).rejects.toMatchObject({
      httpStatus: 503,
      code: 'tenant_bootstrap_pending',
    });
  });
});

describe('S7 req.org seam (BA api-key path)', () => {
  it('TenantDB.forRequest uses req.org.orgId without querying legacy_token_org', async () => {
    // If resolveOrgId fell through to the legacy_token_org lookup, this would
    // be called (and return [] -> 401 tenant_unbound). The BA-key path must
    // short-circuit on req.org and never touch the table.
    let executeCalled = false;
    behavior.execute = async () => {
      executeCalled = true;
      return [];
    };
    const tdb = await TenantDB.forRequest({
      org: { orgId: 'org-from-ba-key', siteConstraint: null, source: 'ba-key' },
    });
    expect(tdb.orgId).toBe('org-from-ba-key');
    expect(executeCalled).toBe(false);
  });

  it('falls back to legacy_token_org when req.org is absent (browser path unchanged)', async () => {
    behavior.execute = async () => [{ org_id: 'arco-labs' }];
    const tdb = await TenantDB.forRequest({ user: { userId: 42 } });
    expect(tdb.orgId).toBe('arco-labs');
  });
});

describe('resolveApiKey: ts_ path (dual-read, fail-closed)', () => {
  const TS_TOKEN = { id: 7, userId: 42, email: 'kai@arcolabs.test', scope: 'write' as const };

  it('succeeds when verifyToken + exactly-one legacy_token_org binding resolve', async () => {
    behavior.verifyToken = async () => ({ ...TS_TOKEN });
    behavior.execute = async () => [{ org_id: 'arco-labs' }];
    const ctx = await resolveApiKey('ts_abc');
    expect(ctx).not.toBeNull();
    expect(ctx!.source).toBe('ts-token');
    expect(ctx!.orgId).toBe('arco-labs');
    expect(ctx!.scope).toBe('write');
    expect(ctx!.siteConstraint).toBeNull();
    expect(ctx!.userId).toBe(42);
    expect(ctx!.email).toBe('kai@arcolabs.test');
    expect(ctx!.viaToken).toBe(7);
  });

  it('returns null (401) when verifyToken rejects', async () => {
    behavior.verifyToken = async () => null;
    expect(await resolveApiKey('ts_abc')).toBeNull();
  });

  it('returns null (401) when there is no legacy_token_org binding (zero rows)', async () => {
    behavior.verifyToken = async () => ({ ...TS_TOKEN });
    behavior.execute = async () => [];
    expect(await resolveApiKey('ts_abc')).toBeNull();
  });

  it('returns null (401) when legacy_token_org is not exactly-one (multi rows)', async () => {
    behavior.verifyToken = async () => ({ ...TS_TOKEN });
    behavior.execute = async () => [{ org_id: 'a' }, { org_id: 'b' }];
    expect(await resolveApiKey('ts_abc')).toBeNull();
  });

  it('returns null (401) on legacy_token_org schema drift (TenantError), not 500', async () => {
    behavior.verifyToken = async () => ({ ...TS_TOKEN });
    behavior.execute = async () => {
      throw schemaMissingTable();
    };
    expect(await resolveApiKey('ts_abc')).toBeNull();
  });
});

describe('resolveApiKey: BA api-key path', () => {
  const baKey = (perms: string[], overrides: Record<string, any> = {}) => ({
    valid: true,
    error: null,
    key: {
      id: 'k1',
      configId: 'default',
      name: 'cli',
      start: 'arcop',
      prefix: null,
      key: 'hashed',
      referenceId: 'arco-labs',
      enabled: true,
      expiresAt: null,
      permissions: { arcops: perms },
      metadata: overrides.metadata ?? null,
      ...overrides,
    },
  });

  it('maps permissions to the highest scope tier', async () => {
    behavior.verifyApiKey = async () => baKey(['read']);
    expect((await resolveApiKey('ba1'))!.scope).toBe('read');
    behavior.verifyApiKey = async () => baKey(['read', 'write']);
    expect((await resolveApiKey('ba1'))!.scope).toBe('write');
    behavior.verifyApiKey = async () => baKey(['read', 'write', 'send']);
    expect((await resolveApiKey('ba1'))!.scope).toBe('send');
  });

  it('send must be explicit (write tier does not imply send)', async () => {
    behavior.verifyApiKey = async () => baKey(['read', 'write']);
    expect((await resolveApiKey('ba1'))!.scope).toBe('write');
  });

  it('orgId = referenceId; source ba-key; no legacy identity', async () => {
    behavior.verifyApiKey = async () => baKey(['read']);
    const ctx = await resolveApiKey('ba1');
    expect(ctx!.orgId).toBe('arco-labs');
    expect(ctx!.source).toBe('ba-key');
    expect(ctx!.userId).toBeNull();
    expect(ctx!.email).toBeNull();
    expect(ctx!.viaToken).toBeNull();
  });

  it('parses siteConstraint from metadata.siteId (number)', async () => {
    behavior.verifyApiKey = async () => baKey(['read'], { metadata: { siteId: 99 } });
    expect((await resolveApiKey('ba1'))!.siteConstraint).toBe(99);
  });

  it('parses siteConstraint from metadata.siteId (numeric string)', async () => {
    behavior.verifyApiKey = async () => baKey(['read'], { metadata: { siteId: '7' } });
    expect((await resolveApiKey('ba1'))!.siteConstraint).toBe(7);
  });

  it('siteConstraint is null when metadata has no siteId', async () => {
    behavior.verifyApiKey = async () => baKey(['read']);
    expect((await resolveApiKey('ba1'))!.siteConstraint).toBeNull();
    expect((await resolveApiKey('ba1'))!.siteConstraints).toBeNull();
  });

  it('parses multi-site siteConstraints and createdByUserId from metadata', async () => {
    behavior.baMembership = { orgId: 'org-a', role: 'member' };
    behavior.verifyApiKey = async () =>
      baKey(['agent_runtime'], {
        metadata: { siteIds: [12, 5, 12], createdByUserId: 'ba-member-7' },
      });
    const ctx = await resolveApiKey('ba1');
    expect(ctx!.siteConstraint).toBeNull();
    expect(ctx!.siteConstraints).toEqual([5, 12]);
    expect(ctx!.createdByUserId).toBe('ba-member-7');

    // Removed member's personal agent_runtime key fails closed
    behavior.baMembership = null;
    expect(await resolveApiKey('ba1')).toBeNull();

    // Legacy unattributed agent_runtime key (no createdByUserId) keeps resolving
    behavior.verifyApiKey = async () =>
      baKey(['agent_runtime'], {
        metadata: { siteId: 5 },
      });
    const legacyCtx = await resolveApiKey('ba-legacy');
    expect(legacyCtx).not.toBeNull();
    expect(legacyCtx!.createdByUserId ?? null).toBeNull();
  });

  it('returns null when verifyApiKey says invalid (disabled)', async () => {
    behavior.verifyApiKey = async () => ({
      valid: false,
      error: { code: 'KEY_DISABLED' },
      key: null,
    });
    expect(await resolveApiKey('ba1')).toBeNull();
  });

  it('returns null when verifyApiKey says invalid (expired)', async () => {
    behavior.verifyApiKey = async () => ({
      valid: false,
      error: { code: 'KEY_EXPIRED' },
      key: null,
    });
    expect(await resolveApiKey('ba1')).toBeNull();
  });

  it('returns null when the key is disabled (defensive belt-and-suspenders)', async () => {
    behavior.verifyApiKey = async () => ({
      valid: true,
      error: null,
      key: { ...baKey(['read']).key, enabled: false },
    });
    expect(await resolveApiKey('ba1')).toBeNull();
  });
});

describe('apiKeyScopeToScope', () => {
  it('read < write < send, highest wins', () => {
    expect(apiKeyScopeToScope({ arcops: ['read'] })).toBe('read');
    expect(apiKeyScopeToScope({ arcops: ['read', 'write'] })).toBe('write');
    expect(apiKeyScopeToScope({ arcops: ['read', 'write', 'send'] })).toBe('send');
    expect(apiKeyScopeToScope({ arcops: ['send'] })).toBe('send');
  });

  it('unknown/empty permissions default to read (fail-safe)', () => {
    expect(apiKeyScopeToScope(null)).toBe('read');
    expect(apiKeyScopeToScope(undefined)).toBe('read');
    expect(apiKeyScopeToScope({})).toBe('read');
    expect(apiKeyScopeToScope({ other: ['x'] })).toBe('read');
  });
});

describe('siteConstraint enforcement helpers', () => {
  it('siteConstraintAllows: null constraint = org-scoped (always allow)', () => {
    expect(siteConstraintAllows(null, 5)).toBe(true);
    expect(siteConstraintAllows(null, null)).toBe(true);
  });

  it('siteConstraintAllows: non-null constraint requires exact site match', () => {
    expect(siteConstraintAllows(5, 5)).toBe(true);
    expect(siteConstraintAllows(5, 6)).toBe(false);
    expect(siteConstraintAllows(5, null)).toBe(false);
    expect(siteConstraintAllows([5, 9], 9)).toBe(true);
    expect(siteConstraintAllows([5, 9], 7)).toBe(false);
    expect(siteConstraintAllows([5, 9], null)).toBe(false);
  });

  it('extractSiteIdFromRequest: /api/sites/:id (and nested)', () => {
    expect(extractSiteIdFromRequest({ url: '/api/sites/42', params: { id: '42' } })).toBe(42);
    expect(
      extractSiteIdFromRequest({ url: '/api/sites/42/inbox/threads', params: { id: '42' } }),
    ).toBe(42);
  });

  it('extractSiteIdFromRequest: /api/analytics/:siteId', () => {
    expect(
      extractSiteIdFromRequest({ url: '/api/analytics/7/overview', params: { siteId: '7' } }),
    ).toBe(7);
  });

  it('extractSiteIdFromRequest: only the integration collection accepts canonical site_id', () => {
    expect(
      extractSiteIdFromRequest({
        url: '/api/integrations?site_id=42',
        query: { site_id: '42' },
      }),
    ).toBe(42);
    expect(
      extractSiteIdFromRequest({
        url: '/api/integrations?siteId=42',
        query: { siteId: '42' },
      }),
    ).toBeNull();
    expect(
      extractSiteIdFromRequest({
        url: '/api/integrations/email/doctor?site_id=42',
        query: { site_id: '42' },
      }),
    ).toBeNull();
  });

  it('extractSiteIdFromRequest: non-site paths return null (directories id is not a site)', () => {
    expect(extractSiteIdFromRequest({ url: '/api/directories/3', params: { id: '3' } })).toBeNull();
    expect(extractSiteIdFromRequest({ url: '/api/sites', params: {} })).toBeNull();
    expect(extractSiteIdFromRequest({ url: '/api/overview', params: {} })).toBeNull();
  });
});

// ── KEH-161: POST /api/sites/:id/move (site move between orgs) ─────────────
// Drives the real pre-auth route handler through the real shim, with the db
// execute queue scripting each repository call in order:
//   1. resolveOrgId (legacy_token_org)   2. assertSiteInOrg
//   3. assertOrgAdmin                    4. adminOrgTarget
//   5. countSiteConstrainedKeys          6. tx: lock source site
//   7..12. tx: provider/billing move preflights  13. tx: preflight graph scope
//   14. tx: lock all site actions        15. tx: lock email channels
//   16. tx: lock v2 deliveries           17. tx: detach disabled channels
//   18..22. tx: cancel OAuth drafts + snapshot Site-owned provider/Git state
//   23. tx: cancel executable actions    24. tx: UPDATE sites RETURNING
//   25. tx: UPDATE site_integrations     26..31. tx: re-home agent graph
// (count runs BEFORE the move transaction - see the route handler comment.)
describe('POST /api/sites/:id/move (KEH-161 site move verb)', () => {
  function queue(...responses: unknown[][]) {
    const q = [...responses];
    behavior.execute = async () => q.shift() ?? [];
  }

  async function invokeMove(opts: {
    id?: string;
    body?: unknown;
    user?: any;
    org?: any;
  }): Promise<{ status: number; body: any }> {
    const wrapped = async (req: any, res: any) => {
      req.user =
        opts.user === undefined
          ? { userId: 1, email: 'kai@arcolabs.test', name: null, viaToken: null }
          : opts.user;
      if (opts.org !== undefined) req.org = opts.org;
      return moveSiteHandler(req, res);
    };
    const request = new Request(`http://localhost/api/sites/${opts.id ?? '12'}/move`, {
      method: 'POST',
      headers: opts.body != null ? { 'content-type': 'application/json' } : {},
      body: opts.body != null ? JSON.stringify(opts.body) : undefined,
    });
    const response = await runNextHandler(wrapped, request, { id: opts.id ?? '12' });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  const HAPPY_QUEUE: unknown[][] = [
    [{ org_id: 'org-test-1' }], // resolveOrgId
    [{ org_id: 'org-test-1' }], // assertSiteInOrg
    [{ role: 'owner' }], // assertOrgAdmin
    [{ id: 'org-examplepartner', slug: 'examplepartner', name: 'examplepartner' }], // adminOrgTarget
    [
      // countSiteConstrainedKeys (JS parse)
      { metadata: '{"siteId": 12}' }, //   match (site id is 12)
      { metadata: null }, //   no metadata
      { metadata: '' }, //   empty
      { metadata: '{"siteId": 99}' }, //   other site
      { metadata: 'not json' }, //   invalid JSON (gate 轮2)
    ],
    [{ id: 12 }], // lock source site
    [], // no GSC link
    [], // no Bing binding
    [], // no Yandex binding
    [], // no GitHub binding
    [], // no Stripe ownership row
    [], // no Arcops platform billing row
    [], // no IndexNow credential
    [], // no IndexNow submission
    [], // no graph scope conflict
    [], // no site-bound agent action
    [{ id: 7, status: 'disabled' }], // disabled email channel
    [], // no executable v2 delivery
    [{ id: 7 }], // detach disabled channel
    [], // detach disabled yandex bindings
    [], // no GSC OAuth draft
    [], // no Bing OAuth draft
    [], // no GitHub install draft
    [], // no GitHub publish receipt
    [], // no Employee Inbox state
    [], // no platform access grant
    [], // no legacy GSC link
    [], // no telegram bots
    [], // no telegram moderation actions
    [], // no telegram moderation overrides
    [], // no discord bots
    [], // no discord moderation actions
    [], // no discord moderation overrides
    [], // no web widgets
    [], // no Git source mapping
    [], // DELETE FROM ops_issues
    [], // no pending/failed agent action
    [
      {
        id: 12,
        domain: 'examplepartner.dev',
        name: 'examplepartner',
        org_id: 'org-examplepartner',
      },
    ], // UPDATE sites
    [{ id: 1 }, { id: 2 }], // UPDATE site_integrations
    [], // agent_sources
    [], // agent_events
    [], // agent_runs
    [], // issue_actions
    [], // site_knowledge_refs
    [], // agent_jobs
    [], // agent_conversations
  ];

  it('moves the site, repoints site-level integrations, reports retired keys', async () => {
    behavior.legacyUserMapToBa = async () => 'ba-user-1';
    queue(...HAPPY_QUEUE);
    const { status, body } = await invokeMove({ body: { target_org: 'examplepartner' } });
    expect(status).toBe(200);
    expect(body.site.org_id).toBe('org-examplepartner');
    expect(body.move.from_org).toBe('org-test-1');
    expect(body.move.to_org).toBe('org-examplepartner');
    expect(body.move.to_org_slug).toBe('examplepartner');
    expect(body.move.site_integrations_moved).toBe(2);
    expect(body.move.email_channels_detached).toBe(1);
    expect(body.move.site_source_mappings_moved).toBe(0);
    expect(body.move.provider_rows_moved).toBe(0);
    expect(body.move.provider_oauth_sessions_canceled).toBe(0);
    expect(body.move.retired_site_keys).toBe(1);
  });

  it('accepts a Better Auth browser admin without a legacy identity bridge', async () => {
    queue(...HAPPY_QUEUE.slice(1));
    const { status, body } = await invokeMove({
      body: { target_org: 'examplepartner' },
      user: { baUserId: 'ba-user-1', userId: null, email: 'kai@arcolabs.test' },
      org: { orgId: 'org-test-1', siteConstraint: null, source: 'session' },
    });
    expect(status).toBe(200);
    expect(body.site.org_id).toBe('org-examplepartner');
  });

  it('refuses org-scoped BA api-keys (no individual identity) with 403 move_requires_human_admin', async () => {
    // BA-key path: req.org pinned by auth, req.user.userId null.
    const { status, body } = await invokeMove({
      body: { target_org: 'examplepartner' },
      user: { userId: null, email: null, name: null, viaToken: null },
      org: { orgId: 'org-test-1', siteConstraint: null, source: 'ba-key' },
    });
    expect(status).toBe(403);
    expect(body.error.code).toBe('move_requires_human_admin');
  });

  it('refuses when the actor has no BA identity mapping (403 identity_not_mapped)', async () => {
    queue([{ org_id: 'org-test-1' }]);
    const { status, body } = await invokeMove({ body: { target_org: 'examplepartner' } });
    expect(status).toBe(403);
    expect(body.error.code).toBe('identity_not_mapped');
  });

  it('422 target_org_required when the body omits the target', async () => {
    const { status, body } = await invokeMove({ body: {} });
    expect(status).toBe(422);
    expect(body.error.code).toBe('target_org_required');
  });

  it('404 (not 403) when the site lives in another org - existence not leaked', async () => {
    behavior.legacyUserMapToBa = async () => 'ba-user-1';
    queue(
      [{ org_id: 'org-test-1' }],
      [{ org_id: 'org-other' }], // assertSiteInOrg sees a different org
    );
    const { status, body } = await invokeMove({ body: { target_org: 'examplepartner' } });
    expect(status).toBe(404);
    expect(body.error.code).toBe('not_found');
  });

  it('403 org_admin_required when the actor is not owner/admin of the source org', async () => {
    behavior.legacyUserMapToBa = async () => 'ba-user-1';
    queue(
      [{ org_id: 'org-test-1' }],
      [{ org_id: 'org-test-1' }],
      [{ role: 'member' }], // plain member, not owner/admin
    );
    const { status, body } = await invokeMove({ body: { target_org: 'examplepartner' } });
    expect(status).toBe(403);
    expect(body.error.code).toBe('org_admin_required');
  });

  it('403 target_org_admin_required when the actor lacks admin membership in the target', async () => {
    behavior.legacyUserMapToBa = async () => 'ba-user-1';
    queue(
      [{ org_id: 'org-test-1' }],
      [{ org_id: 'org-test-1' }],
      [{ role: 'owner' }],
      [], // adminOrgTarget: no matching org/membership
    );
    const { status, body } = await invokeMove({ body: { target_org: 'examplepartner' } });
    expect(status).toBe(403);
    expect(body.error.code).toBe('target_org_admin_required');
  });

  it('422 already_in_org when the target IS the current org', async () => {
    behavior.legacyUserMapToBa = async () => 'ba-user-1';
    queue(
      [{ org_id: 'org-test-1' }],
      [{ org_id: 'org-test-1' }],
      [{ role: 'owner' }],
      [{ id: 'org-test-1', slug: 'arco-labs', name: 'Arco Labs' }],
    );
    const { status, body } = await invokeMove({ body: { target_org: 'arco-labs' } });
    expect(status).toBe(422);
    expect(body.error.code).toBe('already_in_org');
  });

  it('409 move_conflict when the guarded UPDATE matches zero rows (concurrent move)', async () => {
    behavior.legacyUserMapToBa = async () => 'ba-user-1';
    queue(
      [{ org_id: 'org-test-1' }],
      [{ org_id: 'org-test-1' }],
      [{ role: 'owner' }],
      [{ id: 'org-examplepartner', slug: 'examplepartner', name: 'examplepartner' }],
      [{ metadata: null }], // countSiteConstrainedKeys (runs before the tx)
      [], // source site lock matched nothing
    );
    const { status, body } = await invokeMove({ body: { target_org: 'examplepartner' } });
    expect(status).toBe(409);
    expect(body.error.code).toBe('move_conflict');
  });

  it('409 site_move_platform_billing_attached when the Product has Arcops billing history', async () => {
    behavior.legacyUserMapToBa = async () => 'ba-user-1';
    queue(
      [{ org_id: 'org-test-1' }],
      [{ org_id: 'org-test-1' }],
      [{ role: 'owner' }],
      [{ id: 'org-examplepartner', slug: 'examplepartner', name: 'examplepartner' }],
      [{ metadata: null }],
      [{ id: 12 }],
      [], // no GSC link
      [], // no Bing binding
      [], // no Yandex binding
      [], // no GitHub binding
      [], // no Stripe ownership row
      [{ kind: 'entitlement' }], // Arcops platform billing row
    );
    const { status, body } = await invokeMove({ body: { target_org: 'examplepartner' } });
    expect(status).toBe(409);
    expect(body.error.code).toBe('site_move_platform_billing_attached');
  });

  it('re-homes non-Stripe platform_product_access_grants cleanly on moveSiteToOrg', async () => {
    behavior.legacyUserMapToBa = async () => 'ba-user-1';
    const dialect = new PgDialect();
    const executedSql: string[] = [];
    const responses: unknown[][] = [
      [{ org_id: 'org-test-1' }], // resolveOrgId
      [{ org_id: 'org-test-1' }], // assertSiteInOrg
      [{ role: 'owner' }], // assertOrgAdmin
      [{ id: 'org-examplepartner', slug: 'examplepartner', name: 'examplepartner' }], // adminOrgTarget
      [{ metadata: null }], // countSiteConstrainedKeys
      [{ id: 12 }], // lock source site
      [], // no GSC link
      [], // no Bing binding
      [], // no Yandex binding
      [], // no GitHub binding
      [], // no Stripe ownership row
      [], // no Stripe platform billing row
      [], // no IndexNow credential
      [], // no IndexNow submission
      [], // no graph scope conflict
      [], // no site-bound agent action
      [], // no email channels
      [], // no executable v2 delivery
      [], // detach disabled channels
      [], // detach disabled yandex bindings
      [], // no GSC OAuth draft
      [], // no Bing OAuth draft
      [], // no GitHub install draft
      [], // no GitHub publish receipt
      [], // no Employee Inbox state
      [{ grant_uid: 'ppag_test_1' }], // FOR UPDATE lock on platform_product_access_grants
      [], // CREATE TEMP TABLE arcops_site_move_platform_access_grants
      [], // DELETE FROM platform_product_access_grants
      [], // no legacy GSC link
      [], // no telegram bots
      [], // no telegram moderation actions
      [], // no telegram moderation overrides
      [], // no discord bots
      [], // no discord moderation actions
      [], // no discord moderation overrides
      [], // no web widgets
      [], // no Git source mapping
      [], // DELETE FROM ops_issues
      [], // no pending/failed agent action
      [
        {
          id: 12,
          domain: 'examplepartner.dev',
          name: 'examplepartner',
          org_id: 'org-examplepartner',
        },
      ], // UPDATE sites
      [], // INSERT INTO platform_product_access_grants SELECT ... FROM arcops_site_move_platform_access_grants
      [{ id: 1 }], // UPDATE site_integrations
      [], // agent_sources
      [], // agent_events
      [], // agent_runs
      [], // issue_actions
      [], // site_knowledge_refs
      [], // agent_jobs
      [], // agent_conversations
    ];
    behavior.execute = async (q: unknown) => {
      try {
        executedSql.push(dialect.sqlToQuery(q as any).sql);
      } catch {
        executedSql.push(String(q));
      }
      return responses.shift() ?? [];
    };

    const { status, body } = await invokeMove({ body: { target_org: 'examplepartner' } });
    expect(status).toBe(200);
    expect(body.site.org_id).toBe('org-examplepartner');

    const lockIdx = executedSql.findIndex(
      (s) => s.includes('SELECT grant_uid') && s.includes('platform_product_access_grants'),
    );
    const tempIdx = executedSql.findIndex((s) =>
      s.includes('CREATE TEMP TABLE arcops_site_move_platform_access_grants'),
    );
    const deleteIdx = executedSql.findIndex((s) =>
      s.includes('DELETE FROM platform_product_access_grants'),
    );
    const updateSiteIdx = executedSql.findIndex((s) => s.includes('UPDATE sites SET org_id'));
    const reinsertIdx = executedSql.findIndex((s) =>
      s.includes('INSERT INTO platform_product_access_grants'),
    );

    expect(lockIdx).toBeGreaterThan(-1);
    expect(tempIdx).toBe(lockIdx + 1);
    expect(deleteIdx).toBe(tempIdx + 1);
    expect(updateSiteIdx).toBeGreaterThan(deleteIdx);
    expect(reinsertIdx).toBe(updateSiteIdx + 1);

    const billingPreflightSql = executedSql.find((s) =>
      s.includes('FROM platform_product_entitlements'),
    );
    expect(billingPreflightSql).toBeDefined();
    expect(billingPreflightSql).not.toContain('platform_product_access_grants');

    const reinsertSql = executedSql[reinsertIdx]!;
    for (const col of [
      'grant_uid',
      'site_id',
      'org_id',
      'kind',
      'reason',
      'starts_at',
      'expires_at',
      'revoked_at',
      'revoked_by',
      'revoke_reason',
      'created_by',
      'created_at',
      'updated_at',
    ]) {
      expect(reinsertSql).toContain(col);
    }
    expect(reinsertSql).toContain('FROM arcops_site_move_platform_access_grants');
  });

  it('409 agent_graph_scope_conflict before mutating an ambiguous agent graph', async () => {
    behavior.legacyUserMapToBa = async () => 'ba-user-1';
    queue(
      [{ org_id: 'org-test-1' }],
      [{ org_id: 'org-test-1' }],
      [{ role: 'owner' }],
      [{ id: 'org-examplepartner', slug: 'examplepartner', name: 'examplepartner' }],
      [{ metadata: null }],
      [{ id: 12 }],
      [],
      [],
      [],
      [],
      [],
      [],
      [],
      [],
      [{ kind: 'run', id: 91 }],
    );
    const { status, body } = await invokeMove({ body: { target_org: 'examplepartner' } });
    expect(status).toBe(409);
    expect(body.error.code).toBe('agent_graph_scope_conflict');
  });

  it('409 email_channels_active before moving a live workspace binding', async () => {
    behavior.legacyUserMapToBa = async () => 'ba-user-1';
    queue(
      [{ org_id: 'org-test-1' }],
      [{ org_id: 'org-test-1' }],
      [{ role: 'owner' }],
      [{ id: 'org-examplepartner', slug: 'examplepartner', name: 'examplepartner' }],
      [{ metadata: null }],
      [{ id: 12 }],
      [],
      [],
      [],
      [],
      [],
      [],
      [],
      [],
      [],
      [],
      [{ id: 7, status: 'active' }],
    );
    const { status, body } = await invokeMove({ body: { target_org: 'examplepartner' } });
    expect(status).toBe(409);
    expect(body.error.code).toBe('email_channels_active');
  });

  it('409 email_delivery_pending before detaching a disabled channel', async () => {
    behavior.legacyUserMapToBa = async () => 'ba-user-1';
    queue(
      [{ org_id: 'org-test-1' }],
      [{ org_id: 'org-test-1' }],
      [{ role: 'owner' }],
      [{ id: 'org-examplepartner', slug: 'examplepartner', name: 'examplepartner' }],
      [{ metadata: null }],
      [{ id: 12 }],
      [],
      [],
      [],
      [],
      [],
      [],
      [],
      [],
      [],
      [],
      [{ id: 7, status: 'disabled' }],
      [{ id: 88 }],
    );
    const { status, body } = await invokeMove({ body: { target_org: 'examplepartner' } });
    expect(status).toBe(409);
    expect(body.error.code).toBe('email_delivery_pending');
  });

  it('structured 503 (not bare 500) when a tenant table is missing mid-move', async () => {
    behavior.legacyUserMapToBa = async () => 'ba-user-1';
    let calls = 0;
    behavior.execute = async () => {
      calls++;
      if (calls <= 2) return [{ org_id: 'org-test-1' }];
      throw schemaMissingTable(); // member table absent (pre-0019)
    };
    const { status, body } = await invokeMove({ body: { target_org: 'examplepartner' } });
    expect(status).toBe(503);
    expect(body.error.code).toBe('tenant_bootstrap_pending');
  });
});

// ── KEH-172: BA-session API-key issuance + management ───────────────────────
//
// The issuance/management routes authenticate with a Better Auth session (not
// CF Access) because arcops.cc is not behind CF Access. withBaSession is the
// REAL wrapper (only auth.api.getSession is mocked); the route handlers are
// real; the auth.ts helpers are mocked. Matrix: no session 401 / non-member
// 403 / member mint success + plaintext once, plus the role scope ceiling and
// list/revoke.
describe('KEH-172 BA-session api-keys route', () => {
  const SESSION = {
    user: { id: 'ba-user-1', email: 'kai@arcolabs.test', name: 'Kai' },
    session: { activeOrganizationId: 'org-1' },
  };

  async function invokeBa(
    handler: (req: any, res: any) => any,
    init: { method: string; body?: unknown; params?: Record<string, string> },
  ): Promise<{ status: number; body: any }> {
    const url = `http://localhost/api/auth/api-keys${init.params?.id ? `/${init.params.id}` : ''}`;
    const request = new Request(url, {
      method: init.method,
      headers: init.body != null ? { 'content-type': 'application/json' } : {},
      body: init.body != null ? JSON.stringify(init.body) : undefined,
    });
    const response = await runNextHandler(handler, request, init.params ?? {});
    const text = await response.text();
    const body = text ? JSON.parse(text) : null;
    return { status: response.status, body };
  }

  it('POST returns 401 when there is no BA session', async () => {
    behavior.baSession = null;
    const { status, body } = await invokeBa(apiKeysHandler, {
      method: 'POST',
      body: { name: 'k', scope: 'read', organizationId: 'org-1' },
    });
    expect(status).toBe(401);
    expect(body.error.code).toBe('unauthorized');
    expect(body.error.message).toBe('No Better Auth session.');
  });

  it('POST returns 403 when the session user is not a member of the target org', async () => {
    behavior.baSession = SESSION;
    behavior.baMembership = null; // resolveBaUserOrgMembership -> not a member
    const { status } = await invokeBa(apiKeysHandler, {
      method: 'POST',
      body: { name: 'k', scope: 'read', organizationId: 'org-1' },
    });
    expect(status).toBe(403);
  });

  it('POST mints a key for an org member and returns the plaintext exactly once', async () => {
    behavior.baSession = SESSION;
    behavior.baMembership = { orgId: 'org-1', role: 'owner' };
    let createArgs: any = null;
    behavior.createApiKey = async (args: any) => {
      createArgs = args;
      return {
        id: 'key-1',
        name: 'k',
        prefix: 'p',
        start: 'st',
        key: 'plaintext-key',
        enabled: true,
        expiresAt: null,
        createdAt: new Date(),
        referenceId: 'org-1',
      };
    };
    const { status, body } = await invokeBa(apiKeysHandler, {
      method: 'POST',
      body: { name: 'k', scope: 'read', organizationId: 'org-1' },
    });
    expect(status).toBe(201);
    expect(body.apiKey.key).toBe('plaintext-key'); // plaintext returned once
    expect(body.apiKey.scope).toBe('read');
    expect(body.apiKey.organizationId).toBe('org-1');
    // createApiKey received the BA user id, the resolved org, and read perms.
    expect(createArgs.body.userId).toBe('ba-user-1');
    expect(createArgs.body.organizationId).toBe('org-1');
    expect(createArgs.body.permissions).toEqual({ arcops: ['read'] });
  });

  it('POST 403s when a member requests a scope above their ceiling (send)', async () => {
    behavior.baSession = SESSION;
    behavior.baMembership = { orgId: 'org-1', role: 'member' }; // ceiling = read
    let created = false;
    behavior.createApiKey = async () => {
      created = true;
      return {} as any;
    };
    const { status, body } = await invokeBa(apiKeysHandler, {
      method: 'POST',
      body: { name: 'k', scope: 'send', organizationId: 'org-1' },
    });
    expect(status).toBe(403);
    expect(created).toBe(false); // ceiling is checked before createApiKey is called
    expect(body.detail.ceiling).toBe('read');
  });

  it('POST lets a member mint a read key (member ceiling = read)', async () => {
    behavior.baSession = SESSION;
    behavior.baMembership = { orgId: 'org-1', role: 'member' };
    behavior.createApiKey = async () => ({
      id: 'k1',
      name: 'k',
      prefix: 'p',
      start: 's',
      key: 'pk',
      enabled: true,
      expiresAt: null,
      createdAt: new Date(),
      referenceId: 'org-1',
    });
    const { status, body } = await invokeBa(apiKeysHandler, {
      method: 'POST',
      body: { name: 'k', scope: 'read', organizationId: 'org-1' },
    });
    expect(status).toBe(201);
    expect(body.apiKey.key).toBe('pk');
  });

  it('POST validates a site-constrained key against the target org', async () => {
    behavior.baSession = SESSION;
    behavior.baMembership = { orgId: 'org-1', role: 'owner' };
    behavior.execute = async () => [{ org_id: 'org-1' }];
    let createArgs: any = null;
    behavior.createApiKey = async (args: any) => {
      createArgs = args;
      return {
        id: 'site-key',
        name: 'site key',
        prefix: 'p',
        start: 's',
        key: 'pk',
        enabled: true,
        expiresAt: null,
        createdAt: new Date(),
        referenceId: 'org-1',
      };
    };

    const { status, body } = await invokeBa(apiKeysHandler, {
      method: 'POST',
      body: { name: 'site key', scope: 'read', siteId: 5, organizationId: 'org-1' },
    });

    expect(status).toBe(201);
    expect(body.apiKey.siteId).toBe(5);
    expect(body.apiKey.siteIds).toEqual([5]);
    expect(body.apiKey.createdByUserId).toBe('ba-user-1');
    expect(createArgs.body.metadata).toEqual({
      createdByUserId: 'ba-user-1',
      siteIds: [5],
      siteId: 5,
    });
  });

  it('POST rejects a site constraint outside the target org before key creation', async () => {
    behavior.baSession = SESSION;
    behavior.baMembership = { orgId: 'org-1', role: 'owner' };
    behavior.execute = async () => [{ org_id: 'org-2' }];
    let created = false;
    behavior.createApiKey = async () => {
      created = true;
      return {} as any;
    };

    const { status, body } = await invokeBa(apiKeysHandler, {
      method: 'POST',
      body: { name: 'bad site key', scope: 'read', siteId: 5, organizationId: 'org-1' },
    });

    expect(status).toBe(422);
    expect(body.error).toBe('siteId does not belong to the target organization');
    expect(created).toBe(false);
  });

  it('GET lists the org keys, parses scope/siteId, and never returns the hashed key', async () => {
    behavior.baSession = SESSION;
    behavior.baMembership = { orgId: 'org-1', role: 'owner' };
    const listOrgArg: string[] = [];
    behavior.listOrgApiKeys = async (orgId: string) => {
      listOrgArg.push(orgId);
      return [
        {
          id: 'k1',
          name: 'n',
          prefix: 'p',
          start: 's',
          enabled: true,
          expiresAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          lastRequest: null,
          requestCount: 0,
          permissions: JSON.stringify({ arcops: ['read', 'write'] }),
          metadata: JSON.stringify({ siteId: 5 }),
        },
      ];
    };
    const { status, body } = await invokeBa(apiKeysHandler, { method: 'GET' });
    expect(status).toBe(200);
    expect(listOrgArg[0]).toBe('org-1'); // org-scoped list
    expect(body.apiKeys).toHaveLength(1);
    expect(body.apiKeys[0].scope).toBe('write'); // permissions JSON -> scope ladder
    expect(body.apiKeys[0].siteId).toBe(5); // metadata.siteId parsed
    expect(body.apiKeys[0]).not.toHaveProperty('key'); // hashed key never surfaced
  });

  it('DELETE revokes a key for an owner (204)', async () => {
    behavior.baSession = SESSION;
    behavior.baMembership = { orgId: 'org-1', role: 'owner' };
    behavior.revokeOrgApiKey = async () => true;
    const { status } = await invokeBa(apiKeyRevokeHandler, {
      method: 'DELETE',
      params: { id: 'key-1' },
    });
    expect(status).toBe(204);
  });

  it('DELETE 403s for a non-admin member (revoke is owner/admin-gated)', async () => {
    behavior.baSession = SESSION;
    behavior.baMembership = { orgId: 'org-1', role: 'member' };
    const { status } = await invokeBa(apiKeyRevokeHandler, {
      method: 'DELETE',
      params: { id: 'key-1' },
    });
    expect(status).toBe(403);
  });

  it('POST allows a member to mint agent_runtime with multi-site scope and DELETE allows creator to revoke it', async () => {
    behavior.baSession = SESSION;
    behavior.baMembership = { orgId: 'org-1', role: 'member' };
    behavior.execute = async () => [{ org_id: 'org-1' }];
    let createArgs: any = null;
    behavior.createApiKey = async (args: any) => {
      createArgs = args;
      return {
        id: 'rt-key-1',
        name: 'my runtime',
        prefix: 'p',
        start: 's',
        key: 'pk-rt',
        enabled: true,
        expiresAt: null,
        createdAt: new Date(),
        referenceId: 'org-1',
      };
    };
    const mintRes = await invokeBa(apiKeysHandler, {
      method: 'POST',
      body: {
        name: 'my runtime',
        scope: 'agent_runtime',
        siteIds: [9, 5, 9],
        createdByUserId: 'spoofed-user',
        organizationId: 'org-1',
      },
    });
    expect(mintRes.status).toBe(201);
    expect(mintRes.body.apiKey.siteIds).toEqual([5, 9]);
    expect(mintRes.body.apiKey.siteId).toBeNull();
    expect(mintRes.body.apiKey.createdByUserId).toBe('ba-user-1');
    expect(createArgs.body.metadata).toEqual({
      createdByUserId: 'ba-user-1',
      siteIds: [5, 9],
    });

    behavior.listOrgApiKeys = async () => [
      {
        id: 'rt-key-1',
        name: 'my runtime',
        prefix: 'p',
        start: 's',
        enabled: true,
        expiresAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        lastRequest: null,
        requestCount: 0,
        permissions: JSON.stringify({ arcops: ['agent_runtime'] }),
        metadata: JSON.stringify({ createdByUserId: 'ba-user-1', siteIds: [5, 9] }),
      },
    ];
    behavior.revokeOrgApiKey = async () => true;
    const revokeOwn = await invokeBa(apiKeyRevokeHandler, {
      method: 'DELETE',
      params: { id: 'rt-key-1' },
    });
    expect(revokeOwn.status).toBe(204);
  });

  it('DELETE 404s when the key is not in this org (no cross-org existence leak)', async () => {
    behavior.baSession = SESSION;
    behavior.baMembership = { orgId: 'org-1', role: 'owner' };
    behavior.revokeOrgApiKey = async () => false;
    const { status } = await invokeBa(apiKeyRevokeHandler, {
      method: 'DELETE',
      params: { id: 'key-x' },
    });
    expect(status).toBe(404);
  });
});

describe('Better Auth browser cutover wrappers', () => {
  const SESSION = {
    user: { id: 'ba-user-1', email: 'kai@arcolabs.test', name: 'Kai' },
    session: { activeOrganizationId: 'org-1' },
  };

  async function invokeBrowser(
    wrap: (handler: (req: any, res: any) => any) => (req: any, res: any) => any,
    init: { method?: string; params?: Record<string, string>; origin?: string } = {},
  ) {
    let observed: any = null;
    const handler = wrap((req: any, res: any) => {
      observed = { user: req.user, org: req.org, apiKey: req.apiKey };
      return res.status(200).json({ ok: true });
    });
    const headers: Record<string, string> = { host: 'arcops.cc' };
    if (init.origin) headers.origin = init.origin;
    const response = await runNextHandler(
      handler,
      new Request(
        init.params?.id
          ? `https://arcops.cc/api/sites/${init.params.id}/test`
          : 'https://arcops.cc/api/test',
        {
          method: init.method ?? 'GET',
          headers,
        },
      ),
      init.params ?? {},
    );
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, observed };
  }

  for (const [name, wrap] of [
    ['withAuth', withAuth],
    ['withAuthOrToken', withAuthOrToken],
  ] as const) {
    it(`${name}: no BA session -> 401`, async () => {
      behavior.baSession = null;
      const result = await invokeBrowser(wrap);
      expect(result.status).toBe(401);
      expect(result.body.error.code).toBe('unauthorized');
      expect(result.observed).toBeNull();
    });

    it(`${name}: BA session pins mapped actor + org`, async () => {
      behavior.baSession = SESSION;
      behavior.baUserMapToLegacy = async () => 17;
      behavior.baMembership = { orgId: 'org-1', role: 'owner' };
      const result = await invokeBrowser(wrap);
      expect(result.status).toBe(200);
      expect(result.observed.user).toMatchObject({
        baUserId: 'ba-user-1',
        userId: 17,
        email: 'kai@arcolabs.test',
        viaSession: true,
      });
      expect(result.observed.org).toEqual({
        orgId: 'org-1',
        siteConstraint: null,
        source: 'session',
      });
    });

    it(`${name}: ambiguous/missing membership fails closed`, async () => {
      behavior.baSession = SESSION;
      behavior.baMembership = null;
      const result = await invokeBrowser(wrap);
      expect(result.status).toBe(401);
      expect(result.body.error.code).toBe('tenant_unbound');
      expect(result.observed).toBeNull();
    });

    it(`${name}: cross-org site is hidden`, async () => {
      behavior.baSession = SESSION;
      behavior.baMembership = { orgId: 'org-1', role: 'owner' };
      behavior.execute = async () => [{ org_id: 'org-other' }];
      const result = await invokeBrowser(wrap, { params: { id: '42' } });
      expect(result.status).toBe(404);
      expect(result.body.error.code).toBe('site_not_found');
      expect(result.observed).toBeNull();
    });
  }

  it('withAuth blocks cross-origin session mutations before dispatch', async () => {
    behavior.baSession = SESSION;
    behavior.baMembership = { orgId: 'org-1', role: 'owner' };
    const result = await invokeBrowser(withAuth, {
      method: 'POST',
      origin: 'https://evil.example',
    });
    expect(result.status).toBe(403);
    expect(result.body.error.code).toBe('cross_origin_blocked');
  });

  it('normalizeAuthPathname decodes, collapses slashes, lowercases, and throws on malformed input', () => {
    expect(normalizeAuthPathname('https://arcops.cc/api/Sites/42/customers?x=1')).toBe(
      '/api/sites/42/customers',
    );
    expect(normalizeAuthPathname('/api/%73ites/42')).toBe('/api/sites/42');
    expect(normalizeAuthPathname('/api/%53ites/42')).toBe('/api/sites/42');
    expect(normalizeAuthPathname('/api//sites///42/customers')).toBe('/api/sites/42/customers');
    expect(normalizeAuthPathname('/api/Analytics/7/overview')).toBe('/api/analytics/7/overview');
    expect(normalizeAuthPathname('/api/Integrations?site_id=42')).toBe('/api/integrations');

    for (const bad of [
      '/api/sites/%zz',
      '/api/sites/%E0%A4%A',
      '/api/sites/1%00',
      '/api/sites/1%2f2',
      '/api/sites/1%5c2',
      '/api/sites/../2',
      '/api/sites/%2e%2e/2',
    ]) {
      expect(() => normalizeAuthPathname(bad)).toThrow(InvalidAuthPathnameError);
    }
  });

  it('extractSiteIdFromRequest & resolveRequestSiteTarget resist case, percent-encoding, and slash-collapsing bypasses', () => {
    expect(extractSiteIdFromRequest({ url: '/api/Sites/42/customers', params: { id: '42' } })).toBe(
      42,
    );
    expect(extractSiteIdFromRequest({ url: '/api/%73ites/42', params: { id: '42' } })).toBe(42);
    expect(extractSiteIdFromRequest({ url: '/api/%53ites/42', params: { id: '42' } })).toBe(42);
    expect(extractSiteIdFromRequest({ url: '/api//sites/42', params: { id: '42' } })).toBe(42);
    expect(
      extractSiteIdFromRequest({ url: '/api/Analytics/7/overview', params: { siteId: '7' } }),
    ).toBe(7);
    expect(
      extractSiteIdFromRequest({
        url: '/api/Integrations?site_id=42',
        query: { site_id: '42' },
      }),
    ).toBe(42);
    // Fallback to params.siteId even when URL regex does not match
    expect(
      extractSiteIdFromRequest({
        url: '/api/custom/resource',
        params: { siteId: '19' },
      }),
    ).toBe(19);
    // Malformed encoding throws instead of silently returning null
    expect(() => extractSiteIdFromRequest({ url: '/api/sites/%zz/customers' })).toThrow(
      InvalidAuthPathnameError,
    );
    expect(resolveRequestSiteTarget({ url: '/api/sites/%zz/customers' })).toMatchObject({
      kind: 'invalid_path',
    });
    expect(resolveRequestSiteTarget({ url: '/api/sites/not-a-num/customers' })).toMatchObject({
      kind: 'invalid_site_id',
    });
    expect(resolveRequestSiteTarget({ url: '/api/sites/1abc/customers' })).toMatchObject({
      kind: 'invalid_site_id',
    });
  });

  for (const [name, wrap] of [
    ['withAuth', withAuth],
    ['withAuthOrToken', withAuthOrToken],
  ] as const) {
    it(`${name}: blocks cross-org access on case/encoding/slash bypass paths and params.siteId`, async () => {
      behavior.baSession = SESSION;
      behavior.baMembership = { orgId: 'org-1', role: 'owner' };
      behavior.execute = async () => [{ org_id: 'org-other' }];

      const bypassCases: Array<{ url: string; params: Record<string, string> }> = [
        { url: 'https://arcops.cc/api/Sites/42/customers', params: { id: '42' } },
        { url: 'https://arcops.cc/api/%73ites/42', params: { id: '42' } },
        { url: 'https://arcops.cc/api/%53ites/42', params: { id: '42' } },
        { url: 'https://arcops.cc/api//sites/42', params: { id: '42' } },
        { url: 'https://arcops.cc/api/Analytics/42/overview', params: { siteId: '42' } },
        { url: 'https://arcops.cc/api/Integrations?site_id=42', params: {} },
        { url: 'https://arcops.cc/api/custom/path', params: { siteId: '42' } },
      ];

      for (const tc of bypassCases) {
        let reached = false;
        const wrapped = wrap((_req: any, res: any) => {
          reached = true;
          return res.status(200).json({ ok: true });
        });
        const response = await runNextHandler(
          wrapped,
          new Request(tc.url, { headers: { host: 'arcops.cc' } }),
          tc.params,
        );
        expect(response.status, `${name} ${tc.url}`).toBe(404);
        const body = await response.json();
        expect(body.error.code).toBe('site_not_found');
        expect(reached).toBe(false);
      }
    });

    it(`${name}: rejects malformed percent-encoding (400) and invalid /api/sites/:id (400) without skipping`, async () => {
      behavior.baSession = SESSION;
      behavior.baMembership = { orgId: 'org-1', role: 'owner' };
      let reached = false;
      const wrapped = wrap((_req: any, res: any) => {
        reached = true;
        return res.status(200).json({ ok: true });
      });

      const malformedRes = await runNextHandler(
        wrapped,
        new Request('https://arcops.cc/api/sites/%zz/customers', {
          headers: { host: 'arcops.cc' },
        }),
        { id: '%zz' },
      );
      expect(malformedRes.status).toBe(400);
      expect((await malformedRes.json()).error.code).toBe('bad_request');
      expect(reached).toBe(false);

      const invalidIdRes = await runNextHandler(
        wrapped,
        new Request('https://arcops.cc/api/sites/1abc/customers', {
          headers: { host: 'arcops.cc' },
        }),
        { id: '1abc' },
      );
      expect(invalidIdRes.status).toBe(400);
      expect((await invalidIdRes.json()).error.code).toBe('invalid_site_id');
      expect(reached).toBe(false);
    });
  }

  it('defineSiteRoute enforces tdb.assertSiteInOrg automatically before handler execution', async () => {
    behavior.baSession = SESSION;
    behavior.baMembership = { orgId: 'org-1', role: 'owner' };
    // Simulate wrapper passing or direct check: first query (wrapper siteInRequestOrg)
    // sees org-1, second query (defineSiteRoute tdb.assertSiteInOrg) sees org-other.
    let calls = 0;
    behavior.execute = async () => {
      calls++;
      return calls === 1 ? [{ org_id: 'org-1' }] : [{ org_id: 'org-other' }];
    };
    let handlerRan = false;
    const siteRoute = defineSiteRoute({
      GET: {
        handler: async ({ res }) => {
          handlerRan = true;
          return res.status(200).json({ ok: true });
        },
      },
    });

    const response = await runNextHandler(
      siteRoute,
      new Request('https://arcops.cc/api/sites/42/learned-rules', {
        headers: { host: 'arcops.cc' },
      }),
      { id: '42' },
    );
    expect(response.status).toBe(404);
    expect((await response.json()).error.code).toBe('not_found');
    expect(handlerRan).toBe(false);
  });
});
