import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';
import { signSessionCookie } from '@/tests/ba-session-cookie';

const PG_URL = process.env.ARCOPS_TEST_PG_URL ?? process.env.TEST_DATABASE_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

if (PG_URL) {
  process.env.DATABASE_URL = PG_URL;
  process.env.DATABASE_URL_MIGRATE = PG_URL;
  process.env.BETTER_AUTH_URL ||= 'http://localhost';
  process.env.BETTER_AUTH_SECRET ||= 'x'.repeat(32);
  process.env.ENCRYPTION_KEY ||= 'd'.repeat(64);
  process.env.GSC_OAUTH_CID ||= 'test-gsc-client-id';
  process.env.GSC_OAUTH_SECRET ||= 'test-gsc-client-secret';
  process.env.CLOUDFLARE_EMAIL_OAUTH_CLIENT_ID ||= 'cf-cid';
  process.env.CLOUDFLARE_EMAIL_OAUTH_CLIENT_SECRET ||= 'cf-secret';
  process.env.CLOUDFLARE_EMAIL_OAUTH_SCOPES ||= 'memberships.read';
}

async function invokeWithSession(
  specifier: string,
  opts: {
    method: 'GET' | 'POST' | 'PUT' | 'DELETE';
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

describePg('Stage 2A multi-workspace Cloudflare & Google OAuth — real Postgres invariants', () => {
  let sql: postgres.Sql;
  const orgId = 'org-multi-ws-oauth-pg';
  const orgSlug = 'multi-ws-oauth-pg';
  const userId = 'user-multi-ws-oauth-pg';
  const sessionToken = `sess_multi_ws_${crypto.randomUUID().replaceAll('-', '')}`;
  let site1Id: number;
  let site2Id: number;

  beforeAll(async () => {
    sql = postgres(PG_URL!, { max: 2 });
    const [existingOrg] = await sql`SELECT id FROM organization WHERE id = ${orgId}`;
    if (!existingOrg) {
      await sql`
        INSERT INTO organization (id, name, slug, created_at)
        VALUES (${orgId}, 'Multi Workspace OAuth', ${orgSlug}, now())
      `;
    }
    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES (${userId}, 'Multi OAuth Owner', 'multi-oauth@test.dev', true, now(), now())
      ON CONFLICT (id) DO NOTHING
    `;
    await sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at)
      VALUES ('mem_multi_ws_oauth_pg', ${orgId}, ${userId}, 'owner', now())
      ON CONFLICT (id) DO NOTHING
    `;
    await sql`
      INSERT INTO session (id, expires_at, token, created_at, updated_at, user_id, active_organization_id)
      VALUES (
        'sess_row_multi_ws_pg',
        now() + interval '1 day',
        ${sessionToken},
        now(),
        now(),
        ${userId},
        ${orgId}
      )
      ON CONFLICT (token) DO NOTHING
    `;
    const [legacyUser] = await sql`
      INSERT INTO users (email, name)
      VALUES ('multi-oauth-legacy@test.dev', 'Multi OAuth Legacy')
      RETURNING id
    `;
    const [s1] = await sql`
      INSERT INTO sites (domain, name, org_id, user_id)
      VALUES ('alpha-multi.test', 'Alpha Multi', ${orgId}, ${legacyUser.id})
      RETURNING id
    `;
    const [s2] = await sql`
      INSERT INTO sites (domain, name, org_id, user_id)
      VALUES ('beta-multi.test', 'Beta Multi', ${orgId}, ${legacyUser.id})
      RETURNING id
    `;
    site1Id = s1.id;
    site2Id = s2.id;
  }, 60_000);

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
  });

  test('supports multiple Cloudflare email accounts, zone-based auto-selection, and isolated disconnect', async () => {
    const originalFetch = globalThis.fetch;
    process.env.EMAIL_INTEGRATION_V2_ENABLED = '1';
    process.env.EMAIL_OAUTH_CLOUDFLARE_ENABLED = '1';

    let currentMockAccount: { id: string; name: string } = {
      id: 'cf-acct-1',
      name: 'CF Account 1',
    };
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/memberships')) {
        return new Response(
          JSON.stringify({
            success: true,
            result: [{ status: 'accepted', account: currentMockAccount }],
            result_info: { page: 1, total_pages: 1 },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/zones?')) {
        if (url.includes('account.id=cf-acct-1')) {
          return new Response(
            JSON.stringify({
              success: true,
              result: [
                {
                  id: 'zone-alpha',
                  name: 'alpha-multi.test',
                  account: { id: 'cf-acct-1', name: 'CF Account 1' },
                },
              ],
              result_info: { page: 1, total_pages: 1 },
            }),
            { status: 200 },
          );
        }
        if (url.includes('account.id=cf-acct-2')) {
          return new Response(
            JSON.stringify({
              success: true,
              result: [
                {
                  id: 'zone-beta',
                  name: 'beta-multi.test',
                  account: { id: 'cf-acct-2', name: 'CF Account 2' },
                },
              ],
              result_info: { page: 1, total_pages: 1 },
            }),
            { status: 200 },
          );
        }
      }
      if (url.includes('/oauth2/revoke')) {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      throw new Error(`unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;

    try {
      const { createEmailOAuthSession, consumeEmailOAuthSession } =
        await import('@/lib/email-integrations/oauth-state');
      const { disconnectEmailConnection, listEmailConnections, saveOAuthEmailConnection } =
        await import('@/lib/email-integrations/connections');
      const { saveEmailChannelDraft } = await import('@/lib/email-integrations/channels');

      // 1. Connect CF Account 1
      const s1 = await createEmailOAuthSession({
        provider: 'cloudflare_email',
        orgId,
        userId,
        returnTo: '/settings/integrations',
        req: {
          url: 'http://localhost/api/email/connections/cloudflare_email/connect',
          headers: {},
        },
      });
      const c1 = await consumeEmailOAuthSession({
        provider: 'cloudflare_email',
        rawState: s1.state,
        cookieState: s1.state,
        orgId,
        userId,
        redirectUri: s1.redirectUri,
      });
      const conn1 = await saveOAuthEmailConnection({
        orgId,
        userId,
        provider: 'cloudflare_email',
        bundle: {
          accessToken: 'cf-token-1',
          refreshToken: 'cf-refresh-1',
          tokenType: 'Bearer',
          scope: ['memberships.read'],
        },
        expectedAuthorizationVersion: c1.authorizationVersion,
        targetConnectionUid: c1.targetConnectionUid,
        auditActorEmail: 'multi-oauth@test.dev',
      });
      expect(conn1.providerAccountKey).toBe('cf-acct-1');

      // 2. Add Another Account (CF Account 2) WITHOUT connectionUid while conn1 is active
      currentMockAccount = { id: 'cf-acct-2', name: 'CF Account 2' };
      const s2 = await createEmailOAuthSession({
        provider: 'cloudflare_email',
        orgId,
        userId,
        returnTo: '/settings/integrations',
        req: {
          url: 'http://localhost/api/email/connections/cloudflare_email/connect',
          headers: {},
        },
      });
      const c2 = await consumeEmailOAuthSession({
        provider: 'cloudflare_email',
        rawState: s2.state,
        cookieState: s2.state,
        orgId,
        userId,
        redirectUri: s2.redirectUri,
      });
      const conn2 = await saveOAuthEmailConnection({
        orgId,
        userId,
        provider: 'cloudflare_email',
        bundle: {
          accessToken: 'cf-token-2',
          refreshToken: 'cf-refresh-2',
          tokenType: 'Bearer',
          scope: ['memberships.read'],
        },
        expectedAuthorizationVersion: c2.authorizationVersion,
        targetConnectionUid: c2.targetConnectionUid,
        auditActorEmail: 'multi-oauth@test.dev',
      });
      expect(conn2.connectionUid).not.toBe(conn1.connectionUid);
      expect(conn2.providerAccountKey).toBe('cf-acct-2');

      // 3. Auto-select CF connection owning each site's DNS zone when connection_uid is omitted
      const ch1 = await saveEmailChannelDraft({
        orgId,
        siteId: site1Id,
        direction: 'receive',
        value: { address: 'support@alpha-multi.test' },
        auditActor: { email: 'multi-oauth@test.dev' },
      });
      expect(ch1.connection_uid).toBe(conn1.connectionUid);

      const ch2 = await saveEmailChannelDraft({
        orgId,
        siteId: site2Id,
        direction: 'receive',
        value: { address: 'support@beta-multi.test' },
        auditActor: { email: 'multi-oauth@test.dev' },
      });
      expect(ch2.connection_uid).toBe(conn2.connectionUid);

      // 4. List connections shows both with bound_site_count = 1 each
      const listed = await listEmailConnections(orgId);
      expect(listed).toHaveLength(2);
      expect(listed.find((c) => c.connection_uid === conn1.connectionUid)?.bound_site_count).toBe(
        1,
      );
      expect(listed.find((c) => c.connection_uid === conn2.connectionUid)?.bound_site_count).toBe(
        1,
      );

      // 5. Reconnect conn2 colliding with conn1's providerAccountKey fails closed
      await sql`
        UPDATE email_provider_connections
        SET status = 'reconnect_required'
        WHERE id = ${conn2.id}
      `;
      currentMockAccount = { id: 'cf-acct-1', name: 'CF Account 1' };
      const sReconnect = await createEmailOAuthSession({
        provider: 'cloudflare_email',
        orgId,
        userId,
        returnTo: '/settings/integrations',
        connectionUid: conn2.connectionUid,
        req: {
          url: 'http://localhost/api/email/connections/cloudflare_email/connect',
          headers: {},
        },
      });
      const cReconnect = await consumeEmailOAuthSession({
        provider: 'cloudflare_email',
        rawState: sReconnect.state,
        cookieState: sReconnect.state,
        orgId,
        userId,
        redirectUri: sReconnect.redirectUri,
      });
      await expect(
        saveOAuthEmailConnection({
          orgId,
          userId,
          provider: 'cloudflare_email',
          bundle: {
            accessToken: 'cf-token-collide',
            refreshToken: 'cf-refresh-collide',
            tokenType: 'Bearer',
            scope: ['memberships.read'],
          },
          expectedAuthorizationVersion: cReconnect.authorizationVersion,
          targetConnectionUid: cReconnect.targetConnectionUid,
          auditActorEmail: 'multi-oauth@test.dev',
        }),
      ).rejects.toMatchObject({ code: 'connection_account_already_exists' });

      // 6. Disconnect conn1 strictly scoped: conn2 stays active & listed, conn1 excluded from non-disconnected list
      process.env.CLOUDFLARE_EMAIL_OAUTH_CLIENT_ID = 'cf-cid';
      process.env.CLOUDFLARE_EMAIL_OAUTH_CLIENT_SECRET = 'cf-secret';
      process.env.CLOUDFLARE_EMAIL_OAUTH_SCOPES = 'memberships.read';
      await disconnectEmailConnection(orgId, conn1.connectionUid, 'multi-oauth@test.dev');
      const remaining = await listEmailConnections(orgId);
      expect(remaining).toHaveLength(1);
      expect(remaining[0]!.connection_uid).toBe(conn2.connectionUid);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }, 60_000);

  test('supports multiple Google workspace accounts, aggregated GSC/GA4 properties, and per-site bindings', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('oauth2.googleapis.com/token')) {
        const body = String(init?.body ?? '');
        if (body.includes('google-refresh-a')) return Response.json({ access_token: 'access-a' });
        if (body.includes('google-refresh-b')) return Response.json({ access_token: 'access-b' });
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      if (url.includes('searchconsole.googleapis.com/webmasters/v3/sites')) {
        if (auth.includes('access-a')) {
          return Response.json({
            siteEntry: [{ siteUrl: 'sc-domain:alpha-multi.test', permissionLevel: 'siteOwner' }],
          });
        }
        if (auth.includes('access-b')) {
          return Response.json({
            siteEntry: [{ siteUrl: 'sc-domain:beta-multi.test', permissionLevel: 'siteOwner' }],
          });
        }
      }
      if (url.includes('analyticsadmin.googleapis.com/v1beta/accountSummaries')) {
        if (auth.includes('access-a')) {
          return Response.json({
            accountSummaries: [
              {
                displayName: 'Alpha Analytics',
                propertySummaries: [{ property: 'properties/1001', displayName: 'Alpha GA4' }],
              },
            ],
          });
        }
        if (auth.includes('access-b')) {
          return Response.json(
            { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Forbidden' } },
            { status: 403 },
          );
        }
      }
      if (url.includes('searchconsole.googleapis.com/webmasters/v3/sites/')) {
        return Response.json({ rows: [] });
      }
      if (url.includes('oauth2.googleapis.com/revoke')) {
        return new Response(null, { status: 200 });
      }
      throw new Error(`unexpected google fetch: ${url}`);
    }) as unknown as typeof fetch;

    try {
      const {
        disconnectWorkspaceConnection,
        getSiteConnection,
        listWorkspaceConnectionsWithCounts,
        saveWorkspaceConnection,
      } = await import('@/lib/gsc');
      const { systemDb } = await import('@/lib/db/tenant');
      const { getWorkspacePortfolioOverview } = await import('@/lib/db/portfolio-overview');

      const gA = await saveWorkspaceConnection({
        orgId,
        refreshToken: 'google-refresh-a',
        googleEmail: 'alpha@example.test',
        visibleProperties: ['sc-domain:alpha-multi.test'],
        createdByUserId: userId,
        auditActorEmail: 'multi-oauth@test.dev',
        expectedAuthorizationVersion: 0,
      });
      const gB = await saveWorkspaceConnection({
        orgId,
        refreshToken: 'google-refresh-b',
        googleEmail: 'beta@example.test',
        visibleProperties: ['sc-domain:beta-multi.test'],
        createdByUserId: userId,
        auditActorEmail: 'multi-oauth@test.dev',
        expectedAuthorizationVersion: 0,
      });
      expect(gA.connectionUid).not.toBe(gB.connectionUid);

      // Aggregated GSC properties across both accounts
      const gscPropsRes = await invokeWithSession('@/routes/api/sites/$id/gsc/properties', {
        method: 'GET',
        httpPath: `/api/sites/${site2Id}/gsc/properties`,
        params: { id: String(site2Id) },
        sessionToken,
      });
      expect(gscPropsRes.status).toBe(200);
      const gscPropsJson = (await gscPropsRes.json()) as {
        properties: Array<{
          siteUrl: string;
          connection_id: number;
          connection_uid: string;
          google_email: string;
        }>;
      };
      expect(gscPropsJson.properties).toHaveLength(1);
      expect(gscPropsJson.properties[0]).toMatchObject({
        siteUrl: 'sc-domain:beta-multi.test',
        connection_id: gB.id,
        connection_uid: gB.connectionUid,
        google_email: 'beta@example.test',
      });

      // Aggregated GA4 properties degrade gracefully: Account A succeeds, Account B errors 403
      const ga4PropsRes = await invokeWithSession('@/routes/api/sites/$id/gsc/properties', {
        method: 'GET',
        httpPath: `/api/sites/${site1Id}/gsc/properties?type=ga4`,
        params: { id: String(site1Id) },
        sessionToken,
      });
      expect(ga4PropsRes.status).toBe(200);
      const ga4PropsJson = (await ga4PropsRes.json()) as {
        connected: boolean;
        ga4Properties: Array<{
          propertyId: string;
          connection_id: number;
          connection_uid: string;
          google_email: string;
        }>;
        ga4Error: string | null;
        connectionErrors?: Array<{ connection_id: number }>;
      };
      expect(ga4PropsJson.connected).toBe(true);
      expect(ga4PropsJson.ga4Error).toBeNull();
      expect(ga4PropsJson.ga4Properties).toHaveLength(1);
      expect(ga4PropsJson.ga4Properties[0]).toMatchObject({
        propertyId: 'properties/1001',
        connection_id: gA.id,
        connection_uid: gA.connectionUid,
        google_email: 'alpha@example.test',
      });
      expect(ga4PropsJson.connectionErrors).toHaveLength(1);
      expect(ga4PropsJson.connectionErrors![0]!.connection_id).toBe(gB.id);

      // Link site1 to gA (GSC + GA4) and site2 to gB (GSC)
      const link1Res = await invokeWithSession('@/routes/api/sites/$id/gsc/link', {
        method: 'POST',
        httpPath: `/api/sites/${site1Id}/gsc/link`,
        params: { id: String(site1Id) },
        sessionToken,
        body: { property: 'sc-domain:alpha-multi.test', connection_uid: gA.connectionUid },
      });
      expect(link1Res.status).toBe(200);

      const ga4Link1Res = await invokeWithSession('@/routes/api/sites/$id/gsc/link', {
        method: 'POST',
        httpPath: `/api/sites/${site1Id}/gsc/link`,
        params: { id: String(site1Id) },
        sessionToken,
        body: {
          type: 'ga4',
          property: 'properties/1001',
          display_name: 'Alpha GA4',
          connection_uid: gA.connectionUid,
        },
      });
      expect(ga4Link1Res.status).toBe(200);

      const link2Res = await invokeWithSession('@/routes/api/sites/$id/gsc/link', {
        method: 'POST',
        httpPath: `/api/sites/${site2Id}/gsc/link`,
        params: { id: String(site2Id) },
        sessionToken,
        body: { property: 'sc-domain:beta-multi.test', connection_id: gB.id },
      });
      expect(link2Res.status).toBe(200);

      expect((await getSiteConnection(site1Id))?.connectionId).toBe(gA.id);
      expect((await getSiteConnection(site2Id))?.connectionId).toBe(gB.id);

      const listWithCounts = await listWorkspaceConnectionsWithCounts(orgId);
      expect(listWithCounts).toHaveLength(2);
      expect(
        listWithCounts.find((c) => c.connection_uid === gA.connectionUid)?.bound_site_count,
      ).toBe(1);
      expect(
        listWithCounts.find((c) => c.connection_uid === gB.connectionUid)?.bound_site_count,
      ).toBe(1);

      // Mark gB unhealthy: portfolio-overview must show site1=ok and site2=error
      await sql`
        UPDATE gsc_workspace_connections
        SET status = 'reconnect_required', last_health_status = 'fail'
        WHERE id = ${gB.id}
      `;
      const overview = await getWorkspacePortfolioOverview({
        orgId,
        db: systemDb as any,
        exec: ((q: any) => systemDb.execute(q)) as any,
      } as any);
      const p1 = overview.products.find((p) => p.id === site1Id);
      const p2 = overview.products.find((p) => p.id === site2Id);
      expect(p1?.oauth_health).toBe('ok');
      expect(p2?.oauth_health).toBe('error');

      // Disconnect gA -> gB remains in non-disconnected list
      await disconnectWorkspaceConnection(orgId, gA.connectionUid, 'multi-oauth@test.dev');
      const afterDisconnect = await listWorkspaceConnectionsWithCounts(orgId);
      expect(afterDisconnect).toHaveLength(1);
      expect(afterDisconnect[0]!.connection_uid).toBe(gB.connectionUid);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }, 60_000);
});
