// src/tests/gsc-tenant-boundary.test.ts
//
// KEH-363 (S0) - GSC cross-tenant credential/property boundary suite.
//
// Proves, against a real Postgres and the REAL auth path (no mocking):
//   1. getSiteConnection() never falls back to the legacy workspace singleton
//      (the fail-open path that let any site borrow one Google account's
//      grant, and leaked that account's email into other tenants' payloads).
//   2. Org A's browser session cannot read, connect, link, sync, or
//      disconnect org B's site GSC resources - every site GSC route asserts
//      the current org fail-closed (404, existence not leaked).
//   3. A site without its own per-site grant gets an explicit "not connected"
//      state on every surface (data / properties / link / sync) instead of a
//      silent borrow; no response ever carries the singleton's or another
//      tenant's grant email.
//   4. Platform-level disconnect of the legacy singleton can no longer wipe
//      per-site links/connections/cached rows across tenants.
//   5. syncSite() refuses to run for a site with no per-site grant.
//
// Same harness philosophy as cross-tenant.test.ts (§8.3.2): real ts_ users,
// real Better Auth session rows, real route handlers invoked through their
// mounted server.handlers - the arcoseo RLS-silent-failure lesson.
//
// Requires TEST_DATABASE_URL (a throwaway Postgres). Absent -> SKIP, so plain
// `bun test` stays green without a DB.
// Run locally with a disposable database:
//   bun scripts/run-with-disposable-postgres.ts -- bun test src/tests/gsc-tenant-boundary.test.ts

import { describe, it, expect, beforeAll, spyOn } from 'bun:test';
import { and, eq } from 'drizzle-orm';
import { assertDisposablePostgresUrl } from './disposable-postgres';
import { signSessionCookie } from './ba-session-cookie';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL) assertDisposablePostgresUrl(TEST_DATABASE_URL, 'TEST_DATABASE_URL');
const HAS_DB = !!TEST_DATABASE_URL;

// Set the app's DB/auth/crypto env BEFORE importing any app module (the db
// client reads DATABASE_URL at module load; crypto needs a stable key so the
// seeded ciphertext round-trips).
if (HAS_DB) {
  process.env.DATABASE_URL = TEST_DATABASE_URL;
  process.env.DATABASE_URL_MIGRATE = TEST_DATABASE_URL;
  process.env.BETTER_AUTH_URL ||= 'http://localhost';
  process.env.BETTER_AUTH_SECRET ||= 'x'.repeat(32);
  process.env.ORG_API_RATE_LIMIT_PER_MIN ||= '0';
  process.env.ENCRYPTION_KEY ||= 'a'.repeat(64);
}

type Setup = typeof import('./cross-tenant-setup');
type Fixtures = Awaited<ReturnType<Setup['seedCrossTenant']>>;
type GscFixtures = Awaited<ReturnType<Setup['seedGscTenantFixtures']>>;

let setup: Setup | null = null;
let fixtures: Fixtures | null = null;
let gsc: GscFixtures | null = null;

if (HAS_DB) {
  setup = await import('./cross-tenant-setup');
}

// Invoke a mounted route handler the way TanStack does, carrying a real BA
// browser-session cookie. Returns the real Response the client would see.
async function invokeWithSession(
  specifier: string,
  opts: {
    method: 'GET' | 'POST' | 'DELETE';
    httpPath: string;
    params: Record<string, string>;
    sessionToken: string;
    body?: unknown;
  },
): Promise<Response> {
  const mod: any = await import(specifier);
  const handlers = mod.Route?.options?.server?.handlers as Record<
    string,
    (ctx: { request: Request; params?: Record<string, string | undefined> }) => Promise<Response>
  >;
  if (!handlers) throw new Error(`route ${specifier} has no server.handlers`);
  const fn = handlers[opts.method] ?? handlers.GET;
  const signed = await signSessionCookie(opts.sessionToken, process.env.BETTER_AUTH_SECRET!);
  const request = new Request(`http://localhost${opts.httpPath}`, {
    method: opts.method,
    headers: {
      cookie: `arcops.session_token=${signed}`,
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  return fn({ request, params: opts.params });
}

const maybe = HAS_DB ? describe : describe.skip;

maybe('GSC tenant boundary (KEH-363)', () => {
  beforeAll(async () => {
    if (!setup) throw new Error('setup not loaded');
    await setup.resetAndMigrate();
    fixtures = await setup.seedCrossTenant();
    gsc = await setup.seedGscTenantFixtures({
      orgAId: fixtures.orgAId,
      orgBId: fixtures.orgBId,
      orgASiteId: fixtures.orgASiteId,
      orgBSiteId: fixtures.orgBSiteId,
      orgASiteDomain: fixtures.orgASiteDomain,
      orgBSiteDomain: fixtures.orgBSiteDomain,
    });
    // Per-site connect flow needs the platform OAuth app configured.
    const { saveGscCredentials } = await import('@/lib/gsc');
    await saveGscCredentials({ clientId: 'ct-client-id', clientSecret: 'ct-client-secret' });
  }, 300_000);

  // ── 1. lib: no fail-open fallback ─────────────────────────────────────────

  it('getSiteConnection never borrows the legacy singleton', async () => {
    const f = fixtures!;
    const { getSiteConnection, getConnection } = await import('@/lib/gsc');
    // Singleton exists (legacy state) ...
    expect(await getConnection()).not.toBeNull();
    // ... but a site with no per-site grant gets NOTHING (old code returned
    // the singleton here - the fail-open borrow this suite exists to kill).
    expect(await getSiteConnection(f.orgASiteId)).toBeNull();
    // A site with its own grant still resolves to its own row.
    const own = await getSiteConnection(f.orgBSiteId);
    expect(own?.googleEmail).toBe(setup!.GSC_ORG_B_GRANT_EMAIL);
  });

  it('workspace grants require an explicit active same-org binding and OAuth state is single-use', async () => {
    const f = fixtures!;
    const { createGscOAuthSession, consumeGscOAuthSession, getSiteConnection } =
      await import('@/lib/gsc');
    const { createWorkspaceGscOAuthState } = await import('@/lib/gsc-oauth-state');
    const { gscOAuthSessions, gscSiteLinks, gscWorkspaceConnections } = await import('@/db/schema');
    const { systemDb } = await import('@/lib/db/tenant');
    let workspaceId: number | null = null;
    try {
      const [workspace] = await systemDb
        .insert(gscWorkspaceConnections)
        .values({
          connectionUid: `ct_gsc_${crypto.randomUUID().replaceAll('-', '')}`,
          orgId: f.orgAId,
          googleEmail: 'gsc-workspace-a@cross-tenant.test',
          encryptedRefreshToken: 'encrypted-workspace-marker',
          status: 'active',
        })
        .returning({ id: gscWorkspaceConnections.id });
      workspaceId = workspace.id;

      // A Workspace grant is not usable until the Site explicitly binds to it,
      // and the legacy singleton is never consulted.
      expect(await getSiteConnection(f.orgASiteId)).toBeNull();

      await systemDb
        .update(gscSiteLinks)
        .set({ workspaceConnectionId: workspaceId })
        .where(and(eq(gscSiteLinks.orgId, f.orgAId), eq(gscSiteLinks.siteId, f.orgASiteId)));
      const resolved = await getSiteConnection(f.orgASiteId);
      expect(resolved?.source).toBe('workspace');
      expect(resolved?.connectionId).toBe(workspaceId);

      await systemDb
        .update(gscSiteLinks)
        .set({ status: 'disabled' })
        .where(and(eq(gscSiteLinks.orgId, f.orgAId), eq(gscSiteLinks.siteId, f.orgASiteId)));
      expect(await getSiteConnection(f.orgASiteId)).toBeNull();

      await systemDb
        .update(gscWorkspaceConnections)
        .set({ status: 'reconnect_required' })
        .where(eq(gscWorkspaceConnections.id, workspaceId));

      const state = createWorkspaceGscOAuthState(f.orgAId, f.orgASiteId);
      await createGscOAuthSession({
        state,
        orgId: f.orgAId,
        userId: gsc!.orgABaUserId,
        siteId: f.orgASiteId,
        redirectUri: 'https://arcops.cc/api/auth/google/callback',
      });
      expect(
        await consumeGscOAuthSession({
          state,
          orgId: f.orgAId,
          userId: crypto.randomUUID(),
          siteId: f.orgASiteId,
          redirectUri: 'https://arcops.cc/api/auth/google/callback',
        }),
      ).toBeNull();
      expect(
        await consumeGscOAuthSession({
          state,
          orgId: f.orgAId,
          userId: gsc!.orgABaUserId,
          siteId: f.orgASiteId,
          redirectUri: 'https://arcops.cc/api/auth/google/callback',
        }),
      ).not.toBeNull();
      expect(
        await consumeGscOAuthSession({
          state,
          orgId: f.orgAId,
          userId: gsc!.orgABaUserId,
          siteId: f.orgASiteId,
          redirectUri: 'https://arcops.cc/api/auth/google/callback',
        }),
      ).toBeNull();
    } finally {
      if (workspaceId != null) {
        await systemDb
          .delete(gscWorkspaceConnections)
          .where(eq(gscWorkspaceConnections.id, workspaceId));
      }
      await setup!.restoreGscTenantState({
        orgAId: f.orgAId,
        orgBId: f.orgBId,
        orgASiteId: f.orgASiteId,
        orgBSiteId: f.orgBSiteId,
        orgAProperty: gsc!.orgAProperty,
        orgBProperty: gsc!.orgBProperty,
      });
      await systemDb.delete(gscOAuthSessions).where(eq(gscOAuthSessions.orgId, f.orgAId));
    }
  });

  it('workspace grant management path bootstraps and recovers a site binding', async () => {
    const f = fixtures!;
    const { encrypt } = await import('@/lib/crypto');
    const { gscSiteLinks, gscWorkspaceConnections } = await import('@/db/schema');
    const { systemDb } = await import('@/lib/db/tenant');
    const { and, eq } = await import('drizzle-orm');
    const realFetch = globalThis.fetch;
    let workspaceId: number | null = null;
    const property = gsc!.orgAProperty;
    globalThis.fetch = (async (input) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        return Response.json({ access_token: 'workspace-management-access-token' });
      }
      if (url.includes('searchconsole.googleapis.com/webmasters/v3/sites')) {
        return Response.json({ siteEntry: [{ siteUrl: property, permissionLevel: 'siteOwner' }] });
      }
      if (url.includes('searchconsole.googleapis.com/webmasters/v3/sites/')) {
        return Response.json({ rows: [] });
      }
      return realFetch(input);
    }) as typeof fetch;
    try {
      const [workspace] = await systemDb
        .insert(gscWorkspaceConnections)
        .values({
          connectionUid: `ct_gsc_management_${crypto.randomUUID().replaceAll('-', '')}`,
          orgId: f.orgAId,
          googleEmail: 'gsc-management-a@cross-tenant.test',
          encryptedRefreshToken: encrypt('ct-workspace-management-refresh'),
          status: 'active',
        })
        .returning({ id: gscWorkspaceConnections.id });
      workspaceId = workspace.id;

      // Fresh-site bootstrap: no link exists yet, but the org grant is a
      // valid management source for property discovery.
      await systemDb.delete(gscSiteLinks).where(eq(gscSiteLinks.siteId, f.orgASiteId));
      let res = await invokeWithSession('@/routes/api/sites/$id/gsc/properties', {
        method: 'GET',
        httpPath: `/api/sites/${f.orgASiteId}/gsc/properties`,
        params: { id: String(f.orgASiteId) },
        sessionToken: gsc!.orgASessionToken,
      });
      expect(res.status).toBe(200);
      const propertiesBody = (await res.json()) as {
        properties: Array<{ siteUrl: string }>;
      };
      expect(propertiesBody.properties[0].siteUrl).toBe(property);

      res = await invokeWithSession('@/routes/api/sites/$id/gsc/link', {
        method: 'POST',
        httpPath: `/api/sites/${f.orgASiteId}/gsc/link`,
        params: { id: String(f.orgASiteId) },
        sessionToken: gsc!.orgASessionToken,
        body: { property },
      });
      expect(res.status).toBe(200);
      expect((await import('@/lib/gsc')).getSiteLink).toBeDefined();
      const linked = await (await import('@/lib/gsc')).getSiteLink(f.orgASiteId);
      expect(linked?.workspaceConnectionId).toBe(workspaceId);
      expect(linked?.status).toBe('active');
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((await (await import('@/lib/gsc')).getSiteLink(f.orgASiteId))?.lastSyncAt) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(
        (await (await import('@/lib/gsc')).getSiteLink(f.orgASiteId))?.lastSyncAt,
      ).not.toBeNull();

      // A reconnect/disconnect transition may disable the binding, but the
      // same org grant must still be usable by the explicit management path.
      await systemDb
        .update(gscSiteLinks)
        .set({ status: 'disabled' })
        .where(and(eq(gscSiteLinks.orgId, f.orgAId), eq(gscSiteLinks.siteId, f.orgASiteId)));
      res = await invokeWithSession('@/routes/api/sites/$id/gsc/properties', {
        method: 'GET',
        httpPath: `/api/sites/${f.orgASiteId}/gsc/properties`,
        params: { id: String(f.orgASiteId) },
        sessionToken: gsc!.orgASessionToken,
      });
      expect(res.status).toBe(200);

      res = await invokeWithSession('@/routes/api/sites/$id/gsc/doctor', {
        method: 'GET',
        httpPath: `/api/sites/${f.orgASiteId}/gsc/doctor`,
        params: { id: String(f.orgASiteId) },
        sessionToken: gsc!.orgASessionToken,
      });
      expect(res.status).toBe(200);
      const doctorBody = (await res.json()) as {
        effective_route: { status: string };
      };
      expect(doctorBody.effective_route.status).toBe('unconfigured');
    } finally {
      globalThis.fetch = realFetch;
      if (workspaceId != null) {
        await systemDb
          .delete(gscWorkspaceConnections)
          .where(eq(gscWorkspaceConnections.id, workspaceId));
      }
      await setup!.restoreGscTenantState({
        orgAId: f.orgAId,
        orgBId: f.orgBId,
        orgASiteId: f.orgASiteId,
        orgBSiteId: f.orgBSiteId,
        orgAProperty: gsc!.orgAProperty,
        orgBProperty: gsc!.orgBProperty,
      });
    }
  });

  it('platform singleton disconnect cannot wipe per-site links/caches', async () => {
    const f = fixtures!;
    const { deleteConnection, getConnection, getSiteLink, getSiteConnection } =
      await import('@/lib/gsc');
    const { systemDb } = await import('@/lib/db/tenant');
    const { sql } = await import('drizzle-orm');
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(null, { status: 200 })) as unknown as typeof fetch;

    try {
      await deleteConnection('test-platform-admin@example.com');
      expect(await getConnection()).toBeNull();
      // Org B's own grant and BOTH sites' links survive a platform-level
      // disconnect of the legacy singleton (old code deleted every
      // gsc_site_links row and all cached gsc_daily data cross-tenant).
      expect((await getSiteConnection(f.orgBSiteId))?.googleEmail).toBe(
        setup!.GSC_ORG_B_GRANT_EMAIL,
      );
      expect((await getSiteLink(f.orgASiteId))?.gscProperty).toBe(gsc!.orgAProperty);
      expect((await getSiteLink(f.orgBSiteId))?.gscProperty).toBe(gsc!.orgBProperty);
      const daily = (await systemDb.execute(sql`
        SELECT count(*)::int AS n FROM gsc_daily WHERE site_id = ${f.orgBSiteId}
      `)) as Array<{ n: number }>;
      expect(daily[0].n).toBeGreaterThan(0);
    } finally {
      globalThis.fetch = realFetch;
      // On old code deleteConnection() just wiped links/caches cross-tenant
      // (that wipe is what this test proves). Put the fixtures back so the
      // rest of the suite is deterministic either way.
      await setup!.restoreGscTenantState({
        orgAId: f.orgAId,
        orgBId: f.orgBId,
        orgASiteId: f.orgASiteId,
        orgBSiteId: f.orgBSiteId,
        orgAProperty: gsc!.orgAProperty,
        orgBProperty: gsc!.orgBProperty,
      });
      expect(await getConnection()).not.toBeNull();
    }
  });

  // ── 2. org A session vs org B's site: every GSC surface denied ───────────

  it('org A cannot read org B GSC dashboard data', async () => {
    const f = fixtures!;
    const res = await invokeWithSession('@/routes/api/sites/$id/gsc/data', {
      method: 'GET',
      httpPath: `/api/sites/${f.orgBSiteId}/gsc/data`,
      params: { id: String(f.orgBSiteId) },
      sessionToken: gsc!.orgASessionToken,
    });
    expect(res.status).toBe(404);
    const body = await res.text();
    expect(body).not.toContain(setup!.GSC_ORG_B_GRANT_EMAIL);
    expect(body).not.toContain(gsc!.orgBProperty);
  });

  it('org A cannot list GSC properties for org B site', async () => {
    const f = fixtures!;
    const res = await invokeWithSession('@/routes/api/sites/$id/gsc/properties', {
      method: 'GET',
      httpPath: `/api/sites/${f.orgBSiteId}/gsc/properties`,
      params: { id: String(f.orgBSiteId) },
      sessionToken: gsc!.orgASessionToken,
    });
    expect(res.status).toBe(404);
  });

  it('org A cannot start a GSC connect flow for org B site', async () => {
    const f = fixtures!;
    const res = await invokeWithSession('@/routes/api/sites/$id/gsc/connect', {
      method: 'GET',
      httpPath: `/api/sites/${f.orgBSiteId}/gsc/connect`,
      params: { id: String(f.orgBSiteId) },
      sessionToken: gsc!.orgASessionToken,
    });
    expect(res.status).toBe(404);
  });

  it('org A cannot link a GSC property onto org B site', async () => {
    const f = fixtures!;
    const res = await invokeWithSession('@/routes/api/sites/$id/gsc/link', {
      method: 'POST',
      httpPath: `/api/sites/${f.orgBSiteId}/gsc/link`,
      params: { id: String(f.orgBSiteId) },
      sessionToken: gsc!.orgASessionToken,
      body: { property: 'sc-domain:evil-takeover.cross-tenant.test' },
    });
    expect([403, 404]).toContain(res.status);
    // Org B's link row is untouched.
    const { getSiteLink } = await import('@/lib/gsc');
    expect((await getSiteLink(f.orgBSiteId))?.gscProperty).toBe(gsc!.orgBProperty);
  });

  it('an admin cannot link an accessible parent-domain property onto their own site', async () => {
    const f = fixtures!;
    const foreignParentProperty = 'sc-domain:cross-tenant.test';
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) return Response.json({ access_token: 'boundary-access-token' });
      return Response.json({
        // The current site's grant can access the requested parent property.
        // It aggregates sibling tenants, so exact site-domain matching must
        // still reject it.
        siteEntry: [{ siteUrl: foreignParentProperty, permissionLevel: 'siteOwner' }],
      });
    }) as unknown as typeof fetch;
    try {
      const res = await invokeWithSession('@/routes/api/sites/$id/gsc/link', {
        method: 'POST',
        httpPath: `/api/sites/${f.orgBSiteId}/gsc/link`,
        params: { id: String(f.orgBSiteId) },
        sessionToken: gsc!.orgBSessionToken,
        body: { property: foreignParentProperty },
      });
      expect(res.status).toBe(400);
      const { getSiteLink } = await import('@/lib/gsc');
      expect((await getSiteLink(f.orgBSiteId))?.gscProperty).toBe(gsc!.orgBProperty);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('an admin cannot link an accessible www/apex sibling property onto their own site', async () => {
    const f = fixtures!;
    const wwwSiblingProperty = `sc-domain:www.${f.orgBSiteDomain}`;
    const realFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) return Response.json({ access_token: 'boundary-access-token' });
      return Response.json({
        siteEntry: [{ siteUrl: wwwSiblingProperty, permissionLevel: 'siteOwner' }],
      });
    }) as unknown as typeof fetch;
    try {
      const res = await invokeWithSession('@/routes/api/sites/$id/gsc/link', {
        method: 'POST',
        httpPath: `/api/sites/${f.orgBSiteId}/gsc/link`,
        params: { id: String(f.orgBSiteId) },
        sessionToken: gsc!.orgBSessionToken,
        body: { property: wwwSiblingProperty },
      });
      expect(res.status).toBe(400);
      const { getSiteLink } = await import('@/lib/gsc');
      expect((await getSiteLink(f.orgBSiteId))?.gscProperty).toBe(gsc!.orgBProperty);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('org A cannot disconnect org B site GSC grant', async () => {
    const f = fixtures!;
    const res = await invokeWithSession('@/routes/api/sites/$id/gsc/disconnect', {
      method: 'POST',
      httpPath: `/api/sites/${f.orgBSiteId}/gsc/disconnect`,
      params: { id: String(f.orgBSiteId) },
      sessionToken: gsc!.orgASessionToken,
    });
    expect([403, 404]).toContain(res.status);
    const { getSiteConnection, getSiteLink } = await import('@/lib/gsc');
    expect(await getSiteConnection(f.orgBSiteId)).not.toBeNull();
    expect(await getSiteLink(f.orgBSiteId)).not.toBeNull();
  });

  it('org A cannot trigger a GSC sync for org B site', async () => {
    const f = fixtures!;
    const res = await invokeWithSession('@/routes/api/sites/$id/gsc/sync', {
      method: 'POST',
      httpPath: `/api/sites/${f.orgBSiteId}/gsc/sync`,
      params: { id: String(f.orgBSiteId) },
      sessionToken: gsc!.orgASessionToken,
    });
    expect(res.status).toBe(404);
  });

  it('org A cannot read org B keyword/page-queries/rows surfaces', async () => {
    const f = fixtures!;
    for (const [specifier, path] of [
      ['@/routes/api/sites/$id/gsc/keyword', `/api/sites/${f.orgBSiteId}/gsc/keyword?query=x`],
      [
        '@/routes/api/sites/$id/gsc/page-queries',
        `/api/sites/${f.orgBSiteId}/gsc/page-queries?page=x`,
      ],
      ['@/routes/api/sites/$id/gsc/index', `/api/sites/${f.orgBSiteId}/gsc`],
    ] as const) {
      const res = await invokeWithSession(specifier, {
        method: 'GET',
        httpPath: path,
        params: { id: String(f.orgBSiteId) },
        sessionToken: gsc!.orgASessionToken,
      });
      expect(res.status).toBe(404);
      const body = await res.text();
      expect(body).not.toContain('org-b-secret-query');
    }
  });

  // ── 3. no per-site grant = explicit unconfigured state (never a borrow) ──

  it('org A own site without a grant reports googleConnected:false (no email leak)', async () => {
    const f = fixtures!;
    const res = await invokeWithSession('@/routes/api/sites/$id/gsc/data', {
      method: 'GET',
      httpPath: `/api/sites/${f.orgASiteId}/gsc/data`,
      params: { id: String(f.orgASiteId) },
      sessionToken: gsc!.orgASessionToken,
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    // Old code: the singleton leaked through here as googleConnected:true +
    // the global grant's email in an org-A payload.
    expect(body).not.toContain(setup!.GSC_GLOBAL_GRANT_EMAIL);
    expect(body).not.toContain(setup!.GSC_ORG_B_GRANT_EMAIL);
    const json = JSON.parse(body);
    expect(json.googleConnected).toBe(false);
    expect(json.linked).toBe(false);
    expect(json.measurementEligibility).toMatchObject({
      grade: 'evidence_building',
      reason: 'relevant_evidence_missing',
      freshness: 'missing',
      dataThrough: null,
    });
  });

  it('properties for an unconnected own site is an explicit 400, never the singleton', async () => {
    const f = fixtures!;
    const res = await invokeWithSession('@/routes/api/sites/$id/gsc/properties', {
      method: 'GET',
      httpPath: `/api/sites/${f.orgASiteId}/gsc/properties`,
      params: { id: String(f.orgASiteId) },
      sessionToken: gsc!.orgASessionToken,
    });
    // Old code borrowed the singleton and burned a Google token refresh here.
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).not.toContain(setup!.GSC_GLOBAL_GRANT_EMAIL);
    expect(body).not.toContain(setup!.GSC_ORG_B_GRANT_EMAIL);
  });

  it('link on an unconnected own site refuses instead of binding via the singleton', async () => {
    const f = fixtures!;
    const res = await invokeWithSession('@/routes/api/sites/$id/gsc/link', {
      method: 'POST',
      httpPath: `/api/sites/${f.orgASiteId}/gsc/link`,
      params: { id: String(f.orgASiteId) },
      sessionToken: gsc!.orgASessionToken,
      body: { property: gsc!.orgAProperty },
    });
    // Old code accepted this against the borrowed singleton grant (200 +
    // rewrote the link + fired a backfill sync with the global token).
    expect(res.status).toBe(400);
    const { getSiteLink } = await import('@/lib/gsc');
    expect((await getSiteLink(f.orgASiteId))?.gscProperty).toBe(gsc!.orgAProperty);
  });

  it('syncSite refuses a site with no per-site grant', async () => {
    const f = fixtures!;
    const { syncSite } = await import('@/lib/gsc-sync');
    const result = await syncSite(f.orgASiteId, { backfill: false });
    // Old code borrowed the singleton and attempted a token refresh.
    expect(result?.error).toBe('no site connection');
    const { getSiteLink } = await import('@/lib/gsc');
    const link = await getSiteLink(f.orgASiteId);
    // A transient missing grant must not destroy the explicit binding. The
    // next reconnect or manual sync can recover it in place.
    expect(link?.status).toBe('active');
    expect(link?.lastError).toBe('Google account not connected for this site');
  });

  // ── 4. legitimate own-site flow still works ──────────────────────────────

  it('org A admin can still start the connect flow for their own site', async () => {
    const f = fixtures!;
    const res = await invokeWithSession('@/routes/api/sites/$id/gsc/connect', {
      method: 'GET',
      httpPath: `/api/sites/${f.orgASiteId}/gsc/connect`,
      params: { id: String(f.orgASiteId) },
      sessionToken: gsc!.orgASessionToken,
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { url: string };
    expect(json.url).toContain('https://accounts.google.com/o/oauth2/v2/auth');
    // The CSRF state binds this exact site id.
    expect(json.url).toContain(encodeURIComponent(`:${f.orgASiteId}`));
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('gsc_state=');
    const { gscOAuthSessions } = await import('@/db/schema');
    const { systemDb } = await import('@/lib/db/tenant');
    const sessions = await systemDb
      .select({ siteId: gscOAuthSessions.siteId })
      .from(gscOAuthSessions)
      .where(and(eq(gscOAuthSessions.orgId, f.orgAId), eq(gscOAuthSessions.siteId, f.orgASiteId)));
    expect(sessions.length).toBeGreaterThan(0);
  });

  it('gsc/data returns numeric 0 (not null from NaN) when gsc_daily_totals sums to string "0"', async () => {
    const f = fixtures!;
    const { gscDailyTotals } = await import('@/db/schema');
    const { systemDb } = await import('@/lib/db/tenant');
    const [inserted] = await systemDb
      .insert(gscDailyTotals)
      .values({
        siteId: f.orgBSiteId,
        date: '2026-07-30',
        clicks: 0,
        impressions: 0,
        ctr: 0,
        position: 0,
      })
      .returning({ id: gscDailyTotals.id });
    try {
      const res = await invokeWithSession('@/routes/api/sites/$id/gsc/data', {
        method: 'GET',
        httpPath: `/api/sites/${f.orgBSiteId}/gsc/data`,
        params: { id: String(f.orgBSiteId) },
        sessionToken: gsc!.orgBSessionToken,
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as {
        totals: {
          clicks: number;
          impressions: number;
          avg_position: number | null;
          avg_position_prev: number | null;
          avg_ctr: number | null;
          avg_ctr_prev: number | null;
        };
      };
      expect(json.totals.avg_position).toBe(0);
      expect(json.totals.avg_position_prev).toBe(0);
      expect(json.totals.avg_ctr).toBe(0);
      expect(json.totals.avg_ctr_prev).toBe(0);
    } finally {
      await systemDb.delete(gscDailyTotals).where(eq(gscDailyTotals.id, inserted.id));
    }
  });

  // ── 5. upstream failure hygiene: no identifiers in responses OR logs ─────
  //
  // Requirement 4: upstream Google error text can embed the account email and
  // property identifiers. These tests force REAL upstream failures (fetch
  // stubbed to return a marker-laden Google error body - the routes still run
  // their real auth/tenant/refresh code) against org B's OWN site, then assert
  // neither the response body nor anything written to console.error carries
  // the markers. A regression that logs `err.message` again fails here.

  // A Google-style error body deliberately seeded with every identifier class
  // we must never emit: raw upstream code, the grant email, the property.
  const upstreamMarkerBody = () =>
    `invalid_grant: account ${setup!.GSC_ORG_B_GRANT_EMAIL} revoked for ${gsc!.orgBProperty}`;

  function stubGoogleFailure(): () => void {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(upstreamMarkerBody(), { status: 400 })) as unknown as typeof fetch;
    return () => {
      globalThis.fetch = realFetch;
    };
  }

  function expectNoMarkers(text: string) {
    expect(text).not.toContain('invalid_grant');
    expect(text).not.toContain(setup!.GSC_ORG_B_GRANT_EMAIL);
    expect(text).not.toContain(gsc!.orgBProperty);
  }

  // Drive one own-site route into its upstream-failure path and assert both
  // the response and the console.error output stay identifier-free.
  async function expectHygieneOnUpstreamFailure(opts: {
    specifier: string;
    method: 'GET' | 'POST';
    httpPath: string;
    params: Record<string, string>;
  }) {
    const restoreFetch = stubGoogleFailure();
    const spy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await invokeWithSession(opts.specifier, {
        method: opts.method,
        httpPath: opts.httpPath,
        params: opts.params,
        sessionToken: gsc!.orgBSessionToken,
      });
      expect(res.status).toBe(500);
      expectNoMarkers(await res.text());
      // The route MUST have logged its fixed code (proves we hit the failure
      // path - otherwise the marker assertions above are vacuous) ...
      expect(spy).toHaveBeenCalled();
      // ... and whatever it logged carries no identifiers.
      const logged = spy.mock.calls.map((args) => args.map(String).join(' ')).join('\n');
      expectNoMarkers(logged);
    } finally {
      spy.mockRestore();
      restoreFetch();
    }
  }

  it('properties 500 leaks no upstream text in response or logs', async () => {
    const f = fixtures!;
    await expectHygieneOnUpstreamFailure({
      specifier: '@/routes/api/sites/$id/gsc/properties',
      method: 'GET',
      httpPath: `/api/sites/${f.orgBSiteId}/gsc/properties`,
      params: { id: String(f.orgBSiteId) },
    });
  });

  it('keyword 500 leaks no upstream text in response or logs', async () => {
    const f = fixtures!;
    await expectHygieneOnUpstreamFailure({
      specifier: '@/routes/api/sites/$id/gsc/keyword',
      method: 'GET',
      httpPath: `/api/sites/${f.orgBSiteId}/gsc/keyword?query=x`,
      params: { id: String(f.orgBSiteId) },
    });
  });

  it('sync 500 leaks no upstream text in response or logs', async () => {
    const f = fixtures!;
    await expectHygieneOnUpstreamFailure({
      specifier: '@/routes/api/sites/$id/gsc/sync',
      method: 'POST',
      httpPath: `/api/sites/${f.orgBSiteId}/gsc/sync`,
      params: { id: String(f.orgBSiteId) },
    });
  });
});
