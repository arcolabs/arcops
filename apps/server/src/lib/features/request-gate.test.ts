import { afterEach, describe, expect, test } from 'bun:test';

// The request-gate import chain reaches the raw db client (tenant.ts), which
// throws if DATABASE_URL is missing at module load. Bun runs top-level
// statements before any test body, so we pin a syntactically valid URL here
// and load the gate via dynamic import() inside each test (the same pattern
// cross-tenant.test.ts uses). These paths never execute a query (postgres-js
// connects lazily); the real grant-vs-DB resolution is covered by
// gate.pg.test.ts.
process.env.DATABASE_URL ||= 'postgresql://features-test@127.0.0.1:1/features_test';

async function loadGate() {
  const mod = await import('@/lib/features/request-gate');
  return mod;
}

const SAVED = {
  NODE_ENV: process.env.NODE_ENV,
  ARCOPS_SELF_HOSTED: process.env.ARCOPS_SELF_HOSTED,
  FEATURES_DEV_BYPASS: process.env.FEATURES_DEV_BYPASS,
  INBOX_EMPLOYEE_ENABLED: process.env.INBOX_EMPLOYEE_ENABLED,
  UNIFIED_INBOX_ENABLED: process.env.UNIFIED_INBOX_ENABLED,
};

afterEach(() => {
  for (const [key, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function fakeRes() {
  const sent: { status?: number; body?: unknown } = {};
  return {
    status(code: number) {
      sent.status = code;
      return this;
    },
    json(body: unknown) {
      sent.body = body;
      return this;
    },
    sent,
  };
}

describe('ensureFeatureForRequest', () => {
  test('dev bypass on (non-production) => request proceeds, no response written', async () => {
    process.env.NODE_ENV = 'test';
    delete process.env.FEATURES_DEV_BYPASS;
    process.env.INBOX_EMPLOYEE_ENABLED = '1';
    const { ensureFeatureForRequest } = await loadGate();
    const res = fakeRes();
    const proceed = await ensureFeatureForRequest(
      { org: { orgId: 'org-x' } },
      res,
      'inbox_employee',
    );
    expect(proceed).toBe(true);
    expect(res.sent.status).toBeUndefined();
  });

  test('kill-switch off => request denied with 404 feature_not_available, even with a bypass', async () => {
    // Kill-switch precedes the bypass: turning it off must go dark regardless
    // of the dev shortcut, and must emit the existence-hiding 404.
    process.env.NODE_ENV = 'test';
    process.env.FEATURES_DEV_BYPASS = '1';
    process.env.INBOX_EMPLOYEE_ENABLED = '0';
    const { ensureFeatureForRequest } = await loadGate();
    const res = fakeRes();
    const proceed = await ensureFeatureForRequest(
      { org: { orgId: 'org-x' } },
      res,
      'inbox_employee',
    );
    expect(proceed).toBe(false);
    expect(res.sent.status).toBe(404);
    expect((res.sent.body as { error: { code: string } }).error.code).toBe('feature_not_available');
  });

  test('missing org still proceeds under dev bypass (bypass precedes org check)', async () => {
    process.env.NODE_ENV = 'test';
    delete process.env.FEATURES_DEV_BYPASS;
    process.env.INBOX_EMPLOYEE_ENABLED = '1';
    const { ensureFeatureForRequest } = await loadGate();
    const res = fakeRes();
    const proceed = await ensureFeatureForRequest({ org: null }, res, 'inbox_employee');
    expect(proceed).toBe(true);
  });

  test('featureAllowedForOrgId (MCP transport) mirrors the same precedence', async () => {
    // kill-switch off denies even with the dev bypass active
    process.env.NODE_ENV = 'test';
    process.env.FEATURES_DEV_BYPASS = '1';
    process.env.INBOX_EMPLOYEE_ENABLED = '0';
    const { featureAllowedForOrgId } = await loadGate();
    expect(await featureAllowedForOrgId('inbox_employee', 'org-x')).toBe(false);

    // kill-switch on + bypass => allowed without any grant lookup
    process.env.INBOX_EMPLOYEE_ENABLED = '1';
    expect(await featureAllowedForOrgId('inbox_employee', 'org-x')).toBe(true);

    // production semantics without a grant row require the DB; pinned to the
    // bypass branch here so no query is issued (grant resolution is covered
    // by gate.pg.test.ts).
  });

  test('ARCOPS_SELF_HOSTED=1 under NODE_ENV=production allows unified_inbox and inbox_employee without a grant row', async () => {
    process.env.NODE_ENV = 'production';
    process.env.ARCOPS_SELF_HOSTED = '1';
    delete process.env.FEATURES_DEV_BYPASS;
    delete process.env.INBOX_EMPLOYEE_ENABLED;
    delete process.env.UNIFIED_INBOX_ENABLED;

    const { ensureFeatureForRequest, featureAllowedForOrgId } = await loadGate();
    const res = fakeRes();
    expect(
      await ensureFeatureForRequest({ org: { orgId: 'org-selfhost' } }, res, 'unified_inbox'),
    ).toBe(true);
    expect(res.sent.status).toBeUndefined();
    expect(
      await ensureFeatureForRequest({ org: { orgId: 'org-selfhost' } }, res, 'inbox_employee'),
    ).toBe(true);
    expect(await featureAllowedForOrgId('unified_inbox', 'org-selfhost')).toBe(true);

    // Missing org still fails closed in production self-hosted mode.
    const deniedRes = fakeRes();
    expect(await ensureFeatureForRequest({ org: null }, deniedRes, 'unified_inbox')).toBe(false);
    expect(deniedRes.sent.status).toBe(404);

    // Explicit kill-switch=0 still denies in self-hosted mode.
    process.env.UNIFIED_INBOX_ENABLED = '0';
    const disabledRes = fakeRes();
    expect(
      await ensureFeatureForRequest(
        { org: { orgId: 'org-selfhost' } },
        disabledRes,
        'unified_inbox',
      ),
    ).toBe(false);
    expect(disabledRes.sent.status).toBe(404);
  });
});
