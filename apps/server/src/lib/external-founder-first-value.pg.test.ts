import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;
const BASE = 'http://localhost:8080';
const ADMIN_ID = 'first-value-platform-admin';
const ADMIN_ORG = 'first-value-platform-org';
const LEGACY_ADMIN_ID = 1201;
const ADMIN_TOKEN = 'ts_firstvalue_admin_000000000000000000000000000000000000';
const FOREIGN_SITE_ID = 980001;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function responseMock() {
  const response: any = {
    statusCode: 0,
    body: null,
    headers: {} as Record<string, string | number>,
  };
  response.status = (statusCode: number) => {
    response.statusCode = statusCode;
    return response;
  };
  response.json = (body: unknown) => {
    response.body = body;
    return response;
  };
  response.end = (body?: unknown) => {
    response.body = body ?? null;
    return response;
  };
  response.setHeader = (name: string, value: string | number) => {
    response.headers[name] = value;
    return response;
  };
  return response;
}

function cookieHeader(headers: Headers): string {
  const values =
    typeof (headers as any).getSetCookie === 'function'
      ? ((headers as any).getSetCookie() as string[])
      : [headers.get('set-cookie') ?? ''];
  return values
    .flatMap((value) => value.split(/,(?=\s*[^;,=]+=)/))
    .map((value) => value.trim().split(';')[0])
    .filter(Boolean)
    .join('; ');
}

describePg('external founder first-value path - real PostgreSQL', () => {
  let sql: postgres.Sql;
  let appClient: postgres.Sql | undefined;
  let realFetch: typeof fetch;
  let auth: (typeof import('@/lib/auth'))['auth'];
  let invites: typeof import('@/routes/api/invites/index');
  let workspace: typeof import('@/routes/api/auth/workspace');
  let sites: typeof import('@/routes/api/sites/index');
  let collect: typeof import('@/routes/api/collect');
  let apiKeys: typeof import('@/routes/api/auth/api-keys/index');
  let identity: typeof import('@/routes/api/sites/$id/growth/identity');
  const otpByEmail = new Map<string, string>();

  async function callAuth(
    endpoint: string,
    options: { body?: unknown; cookie?: string } = {},
  ): Promise<{ status: number; body: any; headers: Headers }> {
    const headers: Record<string, string> = { origin: BASE };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    if (options.cookie) headers.cookie = options.cookie;
    const response = await auth.handler(
      new Request(`${BASE}/api/auth${endpoint}`, {
        method: options.body === undefined ? 'GET' : 'POST',
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      }),
    );
    const text = await response.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: response.status, body, headers: response.headers };
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.BETTER_AUTH_URL = BASE;
    process.env.BETTER_AUTH_SECRET = 'first-value-integration-secret-0001';
    process.env.AUTH_EMAIL_WEBHOOK_URL = 'http://auth-email.test/send';
    process.env.INVITE_ONLY = '1';
    process.env.INVITE_ADMIN_ORG_SLUG = 'arco-labs';
    process.env.TS_MAINTENANCE = '0';
    delete process.env.RESEND_API_KEY;

    sql = postgres(PG_URL!, { max: 4, prepare: false });
    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const migrationDir = path.join(import.meta.dir, '../db/migrations');
    const migrationFiles = readdirSync(migrationDir)
      .filter((file) => file.endsWith('.sql'))
      .sort();
    for (const file of migrationFiles) {
      const migration = readFileSync(path.join(migrationDir, file), 'utf8');
      for (const statement of migration.split('--> statement-breakpoint')) {
        if (statement.trim()) await sql.unsafe(statement.trim());
      }
    }

    // The platform admin and an unrelated foreign site are test-harness roots.
    // Every resource owned by the founder below is created through a public
    // Arcops auth/API route; no founder row, membership, org, site, event,
    // lifecycle, or API key is inserted by the fixture.
    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${ADMIN_ORG}, 'Platform Admin', 'arco-labs', now())
    `;
    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES (${ADMIN_ID}, 'Platform Admin', 'platform-admin@test.dev', true, now(), now())
    `;
    await sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at)
      VALUES ('first-value-platform-member', ${ADMIN_ORG}, ${ADMIN_ID}, 'owner', now())
    `;
    await sql`
      INSERT INTO users (id, email, name)
      VALUES (${LEGACY_ADMIN_ID}, 'platform-admin@test.dev', 'Platform Admin')
    `;
    await sql`
      INSERT INTO legacy_user_map (legacy_user_id, better_auth_user_id, migration_run)
      VALUES (${LEGACY_ADMIN_ID}, ${ADMIN_ID}, 'first-value-test')
    `;
    await sql`
      INSERT INTO legacy_token_org (token_user_id, org_id, migration_run)
      VALUES (${LEGACY_ADMIN_ID}, ${ADMIN_ORG}, 'first-value-test')
    `;
    await sql`
      INSERT INTO api_tokens (user_id, name, token_hash, scope)
      VALUES (${LEGACY_ADMIN_ID}, 'first-value-bootstrap', ${sha256(ADMIN_TOKEN)}, 'write')
    `;
    await sql`
      INSERT INTO sites (id, user_id, org_id, domain, name)
      VALUES (${FOREIGN_SITE_ID}, ${LEGACY_ADMIN_ID}, ${ADMIN_ORG}, 'foreign.test', 'Foreign Site')
    `;

    ({ auth } = await import('@/lib/auth'));
    invites = await import('@/routes/api/invites/index');
    workspace = await import('@/routes/api/auth/workspace');
    sites = await import('@/routes/api/sites/index');
    collect = await import('@/routes/api/collect');
    apiKeys = await import('@/routes/api/auth/api-keys/index');
    identity = await import('@/routes/api/sites/$id/growth/identity');
    const { db } = await import('@/db/client');
    appClient = (db as any).$client;

    realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
      if (String(url) === process.env.AUTH_EMAIL_WEBHOOK_URL) {
        const payload = JSON.parse(String(init?.body ?? '{}')) as { to?: string; text?: string };
        const otp = payload.text?.match(/\n(\d{6})\n/)?.[1];
        if (payload.to && otp) otpByEmail.set(payload.to, otp);
        return Response.json({ ok: true });
      }
      return realFetch(input, init);
    }) as typeof fetch;
  }, 60_000);

  afterAll(async () => {
    globalThis.fetch = realFetch;
    delete process.env.AUTH_EMAIL_WEBHOOK_URL;
    delete process.env.INVITE_ONLY;
    delete process.env.TS_MAINTENANCE;
    await appClient?.end({ timeout: 2 }).catch(() => {});
    await sql?.end({ timeout: 2 }).catch(() => {});
  });

  test('invite to first read-only diagnosis uses only public founder surfaces', async () => {
    const founderEmail = 'external-founder@test.dev';

    const invitationResponse = responseMock();
    await invites.routeHandler(
      {
        method: 'POST',
        headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
        query: {},
        params: {},
        body: { email: founderEmail, maxUses: 1, expires: '7d' },
      } as any,
      invitationResponse,
    );
    expect(invitationResponse.statusCode).toBe(201);
    const inviteCode = invitationResponse.body.invitation.code as string;

    const inviteCookie = `ba-invite-code=${inviteCode}`;
    const otpResponse = await callAuth('/email-otp/send-verification-otp', {
      cookie: inviteCookie,
      body: { email: founderEmail, type: 'sign-in' },
    });
    expect(otpResponse.status).toBe(200);
    const otp = otpByEmail.get(founderEmail);
    expect(otp).toMatch(/^\d{6}$/);
    const signInResponse = await callAuth('/sign-in/email-otp', {
      cookie: inviteCookie,
      body: { email: founderEmail, otp, name: 'External Founder' },
    });
    expect(signInResponse.status).toBe(200);
    const sessionCookie = cookieHeader(signInResponse.headers);
    expect(sessionCookie).not.toBe('');

    const workspaceResponse = responseMock();
    await workspace.routeHandler(
      {
        method: 'POST',
        headers: { cookie: sessionCookie },
        body: { name: 'External Founder Lab' },
      } as any,
      workspaceResponse,
    );
    expect(workspaceResponse.statusCode).toBe(201);
    const workspaceId = workspaceResponse.body.workspace.id as string;

    const [sessionState] = await sql<{ active_organization_id: string | null }[]>`
      SELECT active_organization_id
      FROM session
      WHERE user_id = ${signInResponse.body.user.id}
    `;
    expect(sessionState.active_organization_id).toBe(workspaceId);

    const siteResponse = responseMock();
    await sites.routeHandler(
      {
        method: 'POST',
        headers: { cookie: sessionCookie },
        query: {},
        params: {},
        body: { name: 'External Product', domain: 'founder.test' },
      } as any,
      siteResponse,
    );
    expect(siteResponse.statusCode).toBe(201);
    const siteId = siteResponse.body.site.id as number;
    expect(siteResponse.body.site.orgId ?? siteResponse.body.site.org_id).toBe(workspaceId);

    const pageviewResponse = responseMock();
    await collect.routeHandler(
      {
        method: 'POST',
        headers: {
          origin: 'https://founder.test',
          'user-agent': 'Arcops first-value test',
          'x-forwarded-for': '203.0.113.10',
        },
        body: {
          site_id: siteId,
          visitor_id: 'founder-visitor-1',
          session_id: 'founder-session-1',
          type: 'pageview',
          url: 'https://founder.test/pricing?utm_source=google',
          pathname: '/pricing',
          hostname: 'founder.test',
          referrer: 'https://google.com/',
          utm_source: 'google',
          screen_width: 1440,
          screen_height: 900,
        },
      } as any,
      pageviewResponse,
    );
    expect(pageviewResponse.statusCode).toBe(200);

    const identifyResponse = responseMock();
    await collect.routeHandler(
      {
        method: 'POST',
        headers: {
          origin: 'https://founder.test',
          'user-agent': 'Arcops first-value test',
          'x-forwarded-for': '203.0.113.10',
        },
        body: {
          site_id: siteId,
          visitor_id: 'founder-visitor-1',
          session_id: 'founder-session-1',
          type: 'identify',
          user: { id: 'founder-user-1', email: 'customer@founder.test' },
          account: { id: 'founder-account-1', name: 'First Customer' },
          screen_width: 1440,
        },
      } as any,
      identifyResponse,
    );
    expect(identifyResponse.statusCode).toBe(200);

    const activationResponse = responseMock();
    await collect.routeHandler(
      {
        method: 'POST',
        headers: {
          origin: 'https://founder.test',
          'user-agent': 'Arcops first-value test',
          'x-forwarded-for': '203.0.113.10',
        },
        body: {
          site_id: siteId,
          visitor_id: 'founder-visitor-1',
          session_id: 'founder-session-1',
          type: 'event',
          name: 'activated',
          user_id: 'founder-user-1',
          account_id: 'founder-account-1',
          pathname: '/app',
          props: '{}',
          screen_width: 1440,
        },
      } as any,
      activationResponse,
    );
    expect(activationResponse.statusCode).toBe(200);

    const keyResponse = responseMock();
    await apiKeys.routeHandler(
      {
        method: 'POST',
        headers: { cookie: sessionCookie },
        body: {
          name: 'First read-only agent',
          scope: 'read',
          organizationId: workspaceId,
          siteId,
        },
      } as any,
      keyResponse,
    );
    expect(keyResponse.statusCode).toBe(201);
    expect(keyResponse.body.apiKey.scope).toBe('read');
    const readKey = keyResponse.body.apiKey.key as string;

    const identityOverviewResponse = responseMock();
    await identity.routeHandler(
      {
        method: 'GET',
        url: `/api/sites/${siteId}/growth/identity`,
        headers: { authorization: `Bearer ${readKey}` },
        query: { id: String(siteId) },
      } as any,
      identityOverviewResponse,
    );
    expect(identityOverviewResponse.statusCode).toBe(200);
    expect(identityOverviewResponse.body.identity.counts).toEqual(
      expect.objectContaining({
        users: 1,
        accounts: 1,
      }),
    );

    const crossTenantResponse = responseMock();
    await identity.routeHandler(
      {
        method: 'GET',
        url: `/api/sites/${FOREIGN_SITE_ID}/growth/identity`,
        headers: { authorization: `Bearer ${readKey}` },
        query: { id: String(FOREIGN_SITE_ID) },
      } as any,
      crossTenantResponse,
    );
    expect(crossTenantResponse.statusCode).toBe(403);
    expect(crossTenantResponse.body.error.code).toBe('site_constraint_violation');
  }, 30_000);
});
