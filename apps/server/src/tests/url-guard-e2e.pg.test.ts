// E2E regression for the url-guard trailing-dot own-domain bypass (gate
// finding: arcops.cc.). Exercises the guard through the REAL route + auth +
// tenant + transport stack against a disposable Postgres, in-process (same
// pattern as cross-tenant.test.ts). Gated on TEST_DATABASE_URL — run via
// `bun run test:tenant:disposable -- bun test src/tests/url-guard-e2e.pg.test.ts`.
import { describe, expect, test, beforeAll } from 'bun:test';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const HAS_DB = !!TEST_DATABASE_URL;

if (HAS_DB) {
  // assertDisposablePostgresUrl refuses anything but ci / arcops_test_*.
  const { assertDisposablePostgresUrl } = await import('./disposable-postgres');
  assertDisposablePostgresUrl(TEST_DATABASE_URL!, 'TEST_DATABASE_URL');
  process.env.DATABASE_URL = TEST_DATABASE_URL;
  process.env.DATABASE_URL_MIGRATE = TEST_DATABASE_URL;
  process.env.ARCOPS_TEST_PG_URL = TEST_DATABASE_URL;
  process.env.BETTER_AUTH_URL ||= 'http://localhost';
  process.env.BETTER_AUTH_SECRET ||= 'x'.repeat(32);
  process.env.ORG_API_RATE_LIMIT_PER_MIN ||= '0';
}

const maybe = HAS_DB ? describe : describe.skip;

// Invoke a route's mounted handler in-process (same shape cross-tenant uses).
async function invokeRoute(
  specifier: string,
  request: Request,
  params: Record<string, string> = {},
): Promise<Response> {
  const mod: any = await import(specifier);
  const handlers = mod.Route?.options?.server?.handlers as Record<
    string,
    (ctx: { request: Request; params?: Record<string, string | undefined> }) => Promise<Response>
  >;
  if (!handlers) throw new Error(`route ${specifier} has no server.handlers`);
  const fn = handlers[request.method as keyof typeof handlers] ?? handlers.GET;
  return fn({ request, params });
}

async function jsonBody(res: Response): Promise<any> {
  return JSON.parse(await res.text());
}

maybe('url-guard E2E: trailing-dot own-domain rejected at write + delivery time', () => {
  let fixtures: Awaited<ReturnType<typeof import('./cross-tenant-setup').seedCrossTenant>> | null =
    null;

  beforeAll(async () => {
    const setup = await import('./cross-tenant-setup');
    await setup.resetAndMigrate();
    fixtures = await setup.seedCrossTenant();
  }, 300_000);

  const OWN_DOMAIN_TRAILING_DOT = [
    'https://arcops.cc./hook',
    'https://api.arcops.cc./hook',
    'https://sub.ops.arco.video./hook',
    'https://ops.arco.video./hook',
  ];

  // ── T11: write-time (POST /api/webhook-endpoints) ────────────────────────
  test('POST /api/webhook-endpoints rejects trailing-dot own-domain with url_points_to_arcops', async () => {
    const f = fixtures!;
    for (const url of OWN_DOMAIN_TRAILING_DOT) {
      const request = new Request('http://localhost/api/webhook-endpoints', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${f.orgASendToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          transport: 'webhook',
          name: 'trailing-dot-probe',
          url,
          enabled_events: ['*'],
        }),
      });
      const res = await invokeRoute('@/routes/api/webhook-endpoints/index', request, {});
      expect(res.status).toBe(400);
      const body = await jsonBody(res);
      expect(body.error?.code).toBe('url_not_allowed');
      expect(body.error?.detail?.reason).toBe('url_points_to_arcops');
    }
  });

  test('POST /api/webhook-endpoints: a non-own-domain trailing-dot URL is NOT flagged url_points_to_arcops (own-domain rejection is specific)', async () => {
    const f = fixtures!;
    // RFC 6761: .invalid is guaranteed not to resolve. The own-domain layer
    // must pass it (not ours); the DNS layer then rejects it. This proves the
    // trailing-dot own-domain rejection above is own-domain-specific, not a
    // blanket rejection of trailing-dot hostnames.
    const request = new Request('http://localhost/api/webhook-endpoints', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${f.orgASendToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        transport: 'webhook',
        name: 'non-own-domain-control',
        url: 'https://example.invalid./hook',
        enabled_events: ['*'],
      }),
    });
    const res = await invokeRoute('@/routes/api/webhook-endpoints/index', request, {});
    expect(res.status).toBe(400);
    const body = await jsonBody(res);
    expect(body.error?.code).toBe('url_not_allowed');
    expect(body.error?.detail?.reason).not.toBe('url_points_to_arcops');
  });

  test('POST/PATCH/DELETE /api/webhook-endpoints allows owner-minted unrestricted write BA key and rejects unattributed, member-minted, site-scoped, and read-only keys', async () => {
    const f = fixtures!;
    const { auth, API_KEY_SCOPES } = await import('@/lib/auth');

    const ownerWriteKey = await auth.api.createApiKey({
      body: {
        name: 'webhook-e2e-owner-write',
        organizationId: f.orgAId,
        userId: f.orgABaUserId,
        permissions: { arcops: [...API_KEY_SCOPES.write.arcops] },
        metadata: { createdByUserId: f.orgABaUserId },
        rateLimitEnabled: false,
      },
    });
    const memberWriteKey = await auth.api.createApiKey({
      body: {
        name: 'webhook-e2e-member-write',
        organizationId: f.orgAId,
        userId: f.orgAMemberBaUserId,
        permissions: { arcops: [...API_KEY_SCOPES.write.arcops] },
        metadata: { createdByUserId: f.orgAMemberBaUserId },
        rateLimitEnabled: false,
      },
    });
    const siteScopedOwnerWriteKey = await auth.api.createApiKey({
      body: {
        name: 'webhook-e2e-site-scoped-write',
        organizationId: f.orgAId,
        userId: f.orgABaUserId,
        permissions: { arcops: [...API_KEY_SCOPES.write.arcops] },
        metadata: { createdByUserId: f.orgABaUserId, siteId: f.orgASiteId },
        rateLimitEnabled: false,
      },
    });
    const ownerReadKey = await auth.api.createApiKey({
      body: {
        name: 'webhook-e2e-owner-read',
        organizationId: f.orgAId,
        userId: f.orgABaUserId,
        permissions: { arcops: [...API_KEY_SCOPES.read.arcops] },
        metadata: { createdByUserId: f.orgABaUserId },
        rateLimitEnabled: false,
      },
    });

    // 1. Authorized owner-minted unrestricted write BA key succeeds on POST, PATCH, and DELETE.
    const createRes = await invokeRoute(
      '@/routes/api/webhook-endpoints/index',
      new Request('http://localhost/api/webhook-endpoints', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${ownerWriteKey.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          transport: 'webhook',
          name: 'cli-owner-hook',
          url: 'https://1.1.1.1/hook',
          enabled_events: ['*'],
        }),
      }),
      {},
    );
    expect(createRes.status).toBe(201);
    const created = await jsonBody(createRes);
    const endpointUid = created.endpoint?.id as string;
    expect(endpointUid).toMatch(/^we_/);
    expect(created.secret).toMatch(/^whsec_/);

    const patchRes = await invokeRoute(
      '@/routes/api/webhook-endpoints/$id',
      new Request(`http://localhost/api/webhook-endpoints/${endpointUid}`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${ownerWriteKey.key}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ name: 'cli-owner-hook-updated' }),
      }),
      { id: endpointUid },
    );
    expect(patchRes.status).toBe(200);
    expect((await jsonBody(patchRes)).endpoint?.name).toBe('cli-owner-hook-updated');

    // 2. Unauthorized keys are rejected across POST, PATCH, and DELETE.
    const unauthorizedKeys = [
      { label: 'unattributed', key: f.orgABaApiKey, code: 'workspace_admin_required' },
      { label: 'member-creator', key: memberWriteKey.key, code: 'workspace_admin_required' },
      {
        label: 'site-scoped',
        key: siteScopedOwnerWriteKey.key,
        code: 'site_constraint_violation',
      },
      { label: 'read-only', key: ownerReadKey.key, code: 'insufficient_scope' },
    ];
    for (const entry of unauthorizedKeys) {
      const postDeny = await invokeRoute(
        '@/routes/api/webhook-endpoints/index',
        new Request('http://localhost/api/webhook-endpoints', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${entry.key}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            transport: 'webhook',
            name: `deny-${entry.label}`,
            url: 'https://1.1.1.1/hook',
            enabled_events: ['*'],
          }),
        }),
        {},
      );
      expect(postDeny.status).toBe(403);
      expect((await jsonBody(postDeny)).error?.code).toBe(entry.code);

      const patchDeny = await invokeRoute(
        '@/routes/api/webhook-endpoints/$id',
        new Request(`http://localhost/api/webhook-endpoints/${endpointUid}`, {
          method: 'PATCH',
          headers: {
            authorization: `Bearer ${entry.key}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ name: `deny-${entry.label}` }),
        }),
        { id: endpointUid },
      );
      expect(patchDeny.status).toBe(403);
      expect((await jsonBody(patchDeny)).error?.code).toBe(entry.code);

      const deleteDeny = await invokeRoute(
        '@/routes/api/webhook-endpoints/$id',
        new Request(`http://localhost/api/webhook-endpoints/${endpointUid}`, {
          method: 'DELETE',
          headers: { authorization: `Bearer ${entry.key}` },
        }),
        { id: endpointUid },
      );
      expect(deleteDeny.status).toBe(403);
      expect((await jsonBody(deleteDeny)).error?.code).toBe(entry.code);
    }

    // 3. Authorized owner-minted unrestricted write BA key deletes cleanly.
    const deleteRes = await invokeRoute(
      '@/routes/api/webhook-endpoints/$id',
      new Request(`http://localhost/api/webhook-endpoints/${endpointUid}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${ownerWriteKey.key}` },
      }),
      { id: endpointUid },
    );
    expect(deleteRes.status).toBe(200);
    expect((await jsonBody(deleteRes)).deleted).toBe(true);
  });

  // ── T12: delivery-time (POST /api/webhook-endpoints/:id/test) ────────────
  test('POST /api/webhook-endpoints/:id/test rejects a trailing-dot own-domain endpoint at delivery time', async () => {
    const f = fixtures!;
    // Seed an endpoint with a trailing-dot own-domain URL DIRECTLY in the DB,
    // bypassing the write-time guard (simulating a config written before the
    // guard tightening, which the delivery-time guard must still catch —
    // design §11: "applied at BOTH write time and delivery time").
    const { systemDb } = await import('@/lib/db/tenant');
    const { encrypt } = await import('@/lib/crypto');
    const { notificationEndpoints } = await import('@/db/schema');
    const endpointUid = `we_e2e_${crypto.randomUUID().replaceAll('-', '')}`;
    await systemDb.insert(notificationEndpoints).values({
      endpointUid,
      orgId: f.orgAId,
      transport: 'webhook',
      name: 'trailing-dot-delivery-probe',
      encryptedConfig: encrypt(
        JSON.stringify({ url: 'https://arcops.cc./hook', secret: 'whsec_e2e_test_only' }),
      )!,
      enabledEvents: ['ping'],
    });

    const testRequest = new Request(`http://localhost/api/webhook-endpoints/${endpointUid}/test`, {
      method: 'POST',
      headers: { authorization: `Bearer ${f.orgABaApiKey}` },
    });
    const res = await invokeRoute('@/routes/api/webhook-endpoints/$id/test', testRequest, {
      id: endpointUid,
    });
    expect(res.status).toBe(200); // a failed ping is 200 (delivery.status='failed')
    const body = await jsonBody(res);
    expect(body.outcome).not.toBe('succeeded');
    expect(body.delivery?.last_error).toBe('url_points_to_arcops');
  });
});
