// KEH-179 (INV-2) - REAL-Postgres acceptance test for the invite-admin wrap.
//
// The orchestrator's hard requirement: a code minted by OUR create must redeem
// through the passwordless paths - validate + Email OTP + the INV-1 OAuth
// shim - without a second hash impl drifting. createInvitation reuses the
// plugin's generateInviteCode + hashInviteCode verbatim; this test pins that
// end-to-end so a future "rewrite the hash" change fails loudly.
//
// Also covers: the invite-admin authz (ts_/browser -> isInviteAdmin, verified
// per-request; BA api-key -> 403 fail-closed per CEO option C 2026-07-19 - a BA
// key carries no attributable creator, so no per-user owner/admin check is
// possible), list/revoke/stats, input validation, and the route HTTP path
// (withAuthOrToken + authz + create) with a real ts_ token.
//
// Skip-guarded like auth.invite-only.pg.test.ts: CI has no Postgres, so without
// ARCOPS_TEST_PG_URL the whole describe skips. Run ALONE (bun shares one module
// registry across test files in a run):
//
//   bun scripts/run-with-disposable-postgres.ts -- bun test src/lib/invite-admin.pg.test.ts

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { INVITE_REGISTER_PATH } from '@/lib/invite-register-path';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

const BASE = 'http://localhost:3000';

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

function fakeIdToken(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'RS256', kid: 'fake' })}.${b64(claims)}.fakesig`;
}

// A deterministic ts_ token seeded into api_tokens for the route HTTP test.
const TS_TOKEN = 'ts_invadmintest_0000000000000000000000000000000000000000';
// A deterministic BA api-key (plaintext) seeded into `apikey` for the option-C
// fail-closed route test. Stored as base64url(SHA-256(plaintext)), matching the
// plugin's defaultKeyHasher.
const BA_KEY_PLAIN = 'ba_invadmintest_orgwritekey_000000000000000000000000000000';

describePg('KEH-179 invite-admin wrap - real Postgres', () => {
  let sql: postgres.Sql;
  let auth: (typeof import('@/lib/auth'))['auth'];
  let lib: typeof import('@/lib/invite-admin');
  let invitesRoute: typeof import('@/routes/api/invites/index');
  let invitesIdRoute: typeof import('@/routes/api/invites/$id');
  let invitesStatsRoute: typeof import('@/routes/api/invites/stats');
  let realFetch: typeof fetch;
  const otpByEmail = new Map<string, string>();

  const ADMIN_ID = 'invite-admin-user';
  const ADMIN_EMAIL = 'invite-admin@test.dev';
  const ADMIN_ORG = 'arco-labs-org-id';
  const OTHER_ORG = 'other-org-id';
  const NONADMIN_BA = 'invite-nonadmin-ba';
  const LEGACY_ADMIN_ID = 1001;
  const LEGACY_NONADMIN_ID = 1002;

  async function callAuth(
    p: string,
    opts: { method?: string; body?: unknown; cookie?: string } = {},
  ): Promise<{ status: number; body: any; headers: Headers }> {
    const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
    const headers: Record<string, string> = { origin: BASE };
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (opts.cookie) headers.cookie = opts.cookie;
    const res = await auth.handler(
      new Request(`${BASE}/api/auth${p}`, {
        method,
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      }),
    );
    const text = await res.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = text;
    }
    return { status: res.status, body, headers: res.headers };
  }

  function setCookieHeader(res: { headers: Headers }): string {
    const raw =
      typeof (res.headers as any).getSetCookie === 'function'
        ? ((res.headers as any).getSetCookie() as string[])
        : [res.headers.get('set-cookie') ?? ''];
    return raw
      .flatMap((c) => c.split(/,(?=\s*[^;,=]+=)/))
      .map((c) => c.trim().split(';')[0])
      .filter(Boolean)
      .join('; ');
  }

  async function signInWithOtp(email: string, inviteCode?: string) {
    const cookie = inviteCode ? `ba-invite-code=${inviteCode}` : undefined;
    const sent = await callAuth('/email-otp/send-verification-otp', {
      body: { email, type: 'sign-in' },
      cookie,
    });
    if (sent.status !== 200) return sent;
    const otp = otpByEmail.get(email);
    expect(otp).toMatch(/^\d{6}$/);
    return callAuth('/sign-in/email-otp', {
      body: { email, otp, name: email.split('@')[0] },
      cookie,
    });
  }

  async function driveOAuthCallback(args: {
    oauthCode: string;
    inviteCookie?: string;
  }): Promise<{ status: number; body: any; headers: Headers }> {
    const init = await callAuth('/sign-in/social', {
      body: { provider: 'google', callbackURL: `${BASE}/` },
    });
    expect(init.status).toBe(200);
    const state = new URL(init.body.url).searchParams.get('state')!;
    const cookie = [setCookieHeader(init), args.inviteCookie].filter(Boolean).join('; ');
    return callAuth(`/callback/google?code=${args.oauthCode}&state=${state}`, { cookie });
  }

  function mockRes() {
    const r: any = { statusCode: 0, body: undefined as any, headers: {} as Record<string, string> };
    r.status = (n: number) => {
      r.statusCode = n;
      return r;
    };
    r.json = (x: unknown) => {
      r.body = x;
      return r;
    };
    r.end = () => {
      r.body = null;
      return r;
    };
    r.setHeader = (k: string, v: string) => {
      r.headers[k] = v;
      return r;
    };
    return r;
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.BETTER_AUTH_URL = BASE;
    process.env.BETTER_AUTH_SECRET = 'invite-admin-integration-test-secret-0002';
    process.env.GOOGLE_OAUTH_CID = 'test-google-cid';
    process.env.GOOGLE_OAUTH_SECRET = 'test-google-secret';
    process.env.AUTH_EMAIL_WEBHOOK_URL = 'http://auth-email.test/send';
    delete process.env.RESEND_API_KEY;
    process.env.INVITE_ADMIN_ORG_SLUG = 'arco-labs';
    delete process.env.INVITE_ONLY;
    // cf-access.ts reads these at module load; set dummies so the no-token
    // branch of withAuthOrToken returns 401 (verifyCfAccessJwt -> null) instead
    // of throwing on missing config.
    process.env.CF_ACCESS_TEAM_DOMAIN = 'test-team.example.com';
    process.env.CF_ACCESS_AUD = 'test-aud';

    sql = postgres(PG_URL!, { max: 2 });
    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const dir = path.join(import.meta.dir, '../db/migrations');
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    for (const f of files) {
      const text = readFileSync(path.join(dir, f), 'utf8');
      for (const stmt of text.split('--> statement-breakpoint')) {
        const s = stmt.trim();
        if (s) await sql.unsafe(s);
      }
    }

    // Bootstrap admin org + its owner (the invite admin).
    await sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${ADMIN_ORG}, 'Arco Labs', 'arco-labs', now())`;
    await sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${OTHER_ORG}, 'Other Org', 'other-org', now())`;
    await sql`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${ADMIN_ID}, 'Invite Admin', ${ADMIN_EMAIL}, true, now(), now())`;
    await sql`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${NONADMIN_BA}, 'Non Admin', 'nonadmin@test.dev', true, now(), now())`;
    await sql`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('mem-admin-1', ${ADMIN_ORG}, ${ADMIN_ID}, 'owner', now())`;
    // Non-admin is a plain 'member' of arco-labs (role not owner/admin -> not invite admin).
    await sql`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('mem-nonadmin-1', ${ADMIN_ORG}, ${NONADMIN_BA}, 'member', now())`;
    // other-org must stay invisible to the admin, but migration 0032's owner
    // guard requires every workspace to have an owner (the tenant-isolation
    // job ends with verify:account-deletion-expand over the whole DB) - give
    // it its own unrelated owner user.
    await sql`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES ('other-org-owner', 'Other Org Owner', 'other-owner@test.dev', true, now(), now())`;
    await sql`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('mem-other-owner-1', ${OTHER_ORG}, 'other-org-owner', 'owner', now())`;

    // Legacy users + M3 bridge + ts_ token + org binding for the route HTTP test.
    await sql`INSERT INTO users (id, email, name) VALUES (${LEGACY_ADMIN_ID}, 'legacy-admin@test.dev', 'Legacy Admin')`;
    await sql`INSERT INTO users (id, email, name) VALUES (${LEGACY_NONADMIN_ID}, 'legacy-nonadmin@test.dev', 'Legacy NonAdmin')`;
    await sql`INSERT INTO legacy_user_map (legacy_user_id, better_auth_user_id, migration_run) VALUES (${LEGACY_ADMIN_ID}, ${ADMIN_ID}, 'test')`;
    await sql`INSERT INTO legacy_user_map (legacy_user_id, better_auth_user_id, migration_run) VALUES (${LEGACY_NONADMIN_ID}, ${NONADMIN_BA}, 'test')`;
    await sql`INSERT INTO legacy_token_org (token_user_id, org_id, migration_run) VALUES (${LEGACY_ADMIN_ID}, ${ADMIN_ORG}, 'test')`;
    await sql`INSERT INTO legacy_token_org (token_user_id, org_id, migration_run) VALUES (${LEGACY_NONADMIN_ID}, ${ADMIN_ORG}, 'test')`;
    await sql`INSERT INTO api_tokens (user_id, name, token_hash, scope) VALUES (${LEGACY_ADMIN_ID}, 'invite-admin', ${sha256(TS_TOKEN)}, 'write')`;

    // Real app graph, imported only now that env points at the scratch database.
    auth = (await import('@/lib/auth')).auth;
    lib = await import('@/lib/invite-admin');
    invitesRoute = await import('@/routes/api/invites/index');
    invitesIdRoute = await import('@/routes/api/invites/$id');
    invitesStatsRoute = await import('@/routes/api/invites/stats');

    // Mock only the auth-email sink and Google's token endpoint; everything
    // else hits the real stack.
    const OAUTH_IDENTITIES: Record<string, { sub: string; email: string; name: string }> = {
      'inv2-oauth-1': {
        sub: 'inv2-oauth-sub-1',
        email: 'inv2-oauth-1@test.dev',
        name: 'OAuth One',
      },
      'inv2-oauth-2': {
        sub: 'inv2-oauth-sub-2',
        email: 'inv2-oauth-2@test.dev',
        name: 'OAuth Two',
      },
    };
    realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
      if (String(url) === process.env.AUTH_EMAIL_WEBHOOK_URL) {
        const payload = JSON.parse(String(init?.body ?? '{}')) as { to?: string; text?: string };
        const otp = payload.text?.match(/\n(\d{6})\n/)?.[1];
        if (payload.to && otp) otpByEmail.set(payload.to, otp);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (String(url).startsWith('https://oauth2.googleapis.com/token')) {
        const bodyStr = typeof init?.body === 'string' ? init.body : '';
        const code = new URLSearchParams(bodyStr).get('code') ?? 'inv2-oauth-1';
        const identity = OAUTH_IDENTITIES[code] ?? OAUTH_IDENTITIES['inv2-oauth-1'];
        return new Response(
          JSON.stringify({
            access_token: 'fake-access-token',
            expires_in: 3600,
            token_type: 'Bearer',
            id_token: fakeIdToken({
              sub: identity.sub,
              email: identity.email,
              name: identity.name,
              email_verified: true,
            }),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return realFetch(input, init);
    }) as typeof fetch;
  }, 60_000);

  afterAll(async () => {
    globalThis.fetch = realFetch;
    delete process.env.AUTH_EMAIL_WEBHOOK_URL;
    if (sql) await sql.end();
  });

  // ── Authz ──────────────────────────────────────────────────────────────────

  test('requireInviteAdminActor: ts_/browser admin -> actor; non-admin -> null; BA-key -> null ALWAYS (option C)', async () => {
    const admin = await lib.requireInviteAdminActor({
      apiKey: { id: '1', scope: 'write', source: 'ts-token' },
      user: { userId: LEGACY_ADMIN_ID },
    });
    expect(admin).not.toBeNull();
    expect(admin!.source).toBe('ts-token');
    expect(admin!.baUserId).toBe(ADMIN_ID);

    // Legacy browser identity keeps the stable legacy audit actor.
    const browser = await lib.requireInviteAdminActor({
      user: { userId: LEGACY_ADMIN_ID },
    });
    expect(browser).not.toBeNull();
    expect(browser!.source).toBe('browser');
    expect(browser!.baUserId).toBe(ADMIN_ID);

    // New Better Auth users may never have a legacy users.id bridge.
    const baOnlyBrowser = await lib.requireInviteAdminActor({
      user: { baUserId: ADMIN_ID, userId: null },
    });
    expect(baOnlyBrowser).toEqual({
      baUserId: ADMIN_ID,
      actor: `browser:ba-user:${ADMIN_ID}`,
      source: 'browser',
    });

    const nonadmin = await lib.requireInviteAdminActor({
      apiKey: { id: '2', scope: 'write', source: 'ts-token' },
      user: { userId: LEGACY_NONADMIN_ID },
    });
    expect(nonadmin).toBeNull();

    const noMapping = await lib.requireInviteAdminActor({
      apiKey: { id: '3', scope: 'write', source: 'ts-token' },
      user: { userId: 999999 },
    });
    expect(noMapping).toBeNull();

    // Option C (CEO 2026-07-19): a BA api-key is rejected on invite-admin
    // routes even when its org IS the invite-admin org - the key carries no
    // attributable creator, so no per-user owner/admin check is possible.
    // (This case previously asserted acceptance at org scope; Gate round 1
    // flagged it as CWE-863 and it now pins the fail-closed behavior.)
    const baAdminOrg = await lib.requireInviteAdminActor({
      apiKey: { id: 'k1', scope: 'write', source: 'ba-key' },
      org: { orgId: ADMIN_ORG },
    });
    expect(baAdminOrg).toBeNull();

    const baOther = await lib.requireInviteAdminActor({
      apiKey: { id: 'k2', scope: 'write', source: 'ba-key' },
      org: { orgId: OTHER_ORG },
    });
    expect(baOther).toBeNull();
  });

  // ── Hash compatibility (the orchestrator's hard requirement) ───────────────
  //
  // A code minted by OUR createInvitation must redeem through the plugin's
  // Email OTP path (validate + /sign-in/email-otp) - proving the hash/codegen reuse is
  // bit-compatible, not a second drifting impl.

  test('CODE MINTED BY US redeems via plugin validate + Email OTP (hash compat)', async () => {
    process.env.INVITE_ONLY = '1';
    try {
      const created = await lib.createInvitation(
        {
          email: 'us-redeem@test.dev',
          orgName: 'Us Redeem Org',
          maxUses: 1,
          note: 'minted by wrap',
        },
        ADMIN_ID,
      );
      expect(created.code).toMatch(/^[0-9a-f]{32}$/); // 16 random bytes hex
      expect(created.metadata).toEqual({ orgName: 'Us Redeem Org', note: 'minted by wrap' });
      expect(created.inviteUrl).toContain(`invite=${created.code}`);
      // KEH-189: inviteUrl path must match the deployed registerPath (SSOT)
      expect(new URL(created.inviteUrl).pathname).toBe(INVITE_REGISTER_PATH);

      // 1. Plugin validate accepts our code.
      const v = await callAuth('/invite-only/validate', { body: { code: created.code } });
      expect(v.status).toBe(200);
      expect(v.body.valid).toBe(true);
      expect(v.body.expiresAt).toBeTruthy();

      // 2. Email OTP signup with our code consumes it + provisions the org.
      const signup = await signInWithOtp('us-redeem@test.dev', created.code);
      expect(signup.status).toBe(200);
      expect(signup.body.user.id).toBeTruthy();

      const [inv] =
        await sql`SELECT use_count, used_by, used_at FROM invitation WHERE code_hash = ${sha256(created.code)}`;
      expect(inv.use_count).toBe(1);
      expect(inv.used_by).toBe(signup.body.user.id);
      expect(inv.used_at).not.toBeNull();

      const orgs = await sql`SELECT id FROM organization WHERE name = 'Us Redeem Org'`;
      expect(orgs).toHaveLength(1);
      const members =
        await sql`SELECT role FROM member WHERE organization_id = ${orgs[0].id} AND user_id = ${signup.body.user.id}`;
      expect(members).toHaveLength(1);
      expect(members[0].role).toBe('owner');

      // 3. Replay rejected (single-use consumed).
      const replay = await signInWithOtp('us-redeem-2@test.dev', created.code);
      expect(replay.status).toBe(403);
    } finally {
      delete process.env.INVITE_ONLY;
    }
  });

  test('CODE MINTED BY US redeems via the INV-1 OAuth shim (hash compat, OAuth path)', async () => {
    process.env.INVITE_ONLY = '1';
    try {
      const created = await lib.createInvitation(
        { email: 'inv2-oauth-1@test.dev', orgName: 'Us OAuth Org' },
        ADMIN_ID,
      );

      const cb = await driveOAuthCallback({
        oauthCode: 'inv2-oauth-1',
        inviteCookie: `ba-invite-code=${created.code}`,
      });
      expect(cb.status).toBe(302);

      const users = await sql`SELECT id FROM "user" WHERE email = 'inv2-oauth-1@test.dev'`;
      expect(users).toHaveLength(1);

      const [inv] =
        await sql`SELECT use_count, used_by, used_at FROM invitation WHERE code_hash = ${sha256(created.code)}`;
      expect(inv.use_count).toBe(1);
      expect(inv.used_by).toBe(users[0].id);

      const orgs = await sql`SELECT id FROM organization WHERE name = 'Us OAuth Org'`;
      expect(orgs).toHaveLength(1);
      const members =
        await sql`SELECT role FROM member WHERE organization_id = ${orgs[0].id} AND user_id = ${users[0].id}`;
      expect(members).toHaveLength(1);
      expect(members[0].role).toBe('owner');
    } finally {
      delete process.env.INVITE_ONLY;
    }
  });

  // ── Route HTTP path (withAuthOrToken + authz + create) with a real ts_ token ─

  test('POST /api/invites with ts_ admin token -> 201 + code; code redeems via plugin validate', async () => {
    const res = mockRes();
    await invitesRoute.routeHandler(
      {
        method: 'POST',
        headers: { authorization: `Bearer ${TS_TOKEN}` },
        body: { email: 'route@test.dev', orgName: 'Route Org', maxUses: 1, expires: '7d' },
        query: {},
        params: {},
      } as any,
      res as any,
    );
    expect(res.statusCode).toBe(201);
    expect(res.body.invitation.code).toMatch(/^[0-9a-f]{32}$/);
    expect(res.body.invitation.email).toBe('route@test.dev');
    expect(res.body.invitation.maxUses).toBe(1);

    // The minted code is redeemable by the plugin (hash compat through the HTTP path).
    process.env.INVITE_ONLY = '1';
    try {
      const v = await callAuth('/invite-only/validate', {
        body: { code: res.body.invitation.code },
      });
      expect(v.status).toBe(200);
      expect(v.body.valid).toBe(true);
    } finally {
      delete process.env.INVITE_ONLY;
    }
  });

  test('POST /api/invites with NO token -> 401; with non-admin ts_ token -> 403', async () => {
    // Non-admin ts_ token (seed a second token for the non-admin legacy user).
    await sql`INSERT INTO api_tokens (user_id, name, token_hash, scope) VALUES (${LEGACY_NONADMIN_ID}, 'na', ${sha256('ts_nonadmin_x'.padEnd(43, '0'))}, 'write')`;
    const nonAdminToken = 'ts_nonadmin_x'.padEnd(43, '0');

    const noToken = mockRes();
    await invitesRoute.routeHandler(
      { method: 'POST', headers: {}, body: { email: 'a@b.test' }, query: {}, params: {} } as any,
      noToken as any,
    );
    expect(noToken.statusCode).toBe(401);

    const forbidden = mockRes();
    await invitesRoute.routeHandler(
      {
        method: 'POST',
        headers: { authorization: `Bearer ${nonAdminToken}` },
        body: { email: 'a@b.test' },
        query: {},
        params: {},
      } as any,
      forbidden as any,
    );
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.body.error.code).toBe('invite_admin_required');
  });

  // ── Option C: BA api-key -> 403 fail-closed on EVERY invite-admin route ─────
  //
  // Seeds a REAL BA org-scoped write key whose referenceId IS the invite-admin
  // org - the exact shape Gate round 1 flagged (generic write key, no
  // attributable creator). The key itself must verify (proving the 403 comes
  // from the invite-admin gate, not from a bad key), and all four routes must
  // reject it; the same routes must still serve a ts_ admin.

  test('BA api-key (org = invite-admin org, write scope) -> 403 on create/ls/revoke/stats; ts_ admin -> 200', async () => {
    const baKeyHash = createHash('sha256').update(BA_KEY_PLAIN).digest('base64url');
    await sql`INSERT INTO apikey (id, config_id, name, reference_id, key, enabled, rate_limit_enabled, permissions, created_at, updated_at)
      VALUES ('ba-key-orgwrite-1', 'default', 'org-write-key', ${ADMIN_ORG}, ${baKeyHash}, true, false,
        ${JSON.stringify({ arcops: ['read', 'write'] })}, now(), now())`;

    const baHeaders = { authorization: `Bearer ${BA_KEY_PLAIN}` };
    const expectForbidden = (res: any) => {
      expect(res.statusCode).toBe(403);
      expect(res.body.error.code).toBe('invite_admin_required');
    };

    // POST /api/invites (create)
    const post = mockRes();
    await invitesRoute.routeHandler(
      {
        method: 'POST',
        headers: baHeaders,
        body: { email: 'ba@test.dev' },
        query: {},
        params: {},
      } as any,
      post as any,
    );
    expectForbidden(post);

    // GET /api/invites (ls)
    const ls = mockRes();
    await invitesRoute.routeHandler(
      { method: 'GET', headers: baHeaders, query: {}, params: {} } as any,
      ls as any,
    );
    expectForbidden(ls);

    // GET /api/invites/stats
    const statsRes = mockRes();
    await invitesStatsRoute.routeHandler(
      { method: 'GET', headers: baHeaders, query: {}, params: {} } as any,
      statsRes as any,
    );
    expectForbidden(statsRes);

    // DELETE /api/invites/:id (revoke) - authz runs before the id lookup.
    const del = mockRes();
    await invitesIdRoute.routeHandler(
      { method: 'DELETE', headers: baHeaders, query: {}, params: { id: 'any-id' } } as any,
      del as any,
    );
    expectForbidden(del);

    // The same read routes still serve a ts_ admin (option C touches only the
    // BA-key path; ts_/browser behavior is unchanged).
    const tsLs = mockRes();
    await invitesRoute.routeHandler(
      {
        method: 'GET',
        headers: { authorization: `Bearer ${TS_TOKEN}` },
        query: {},
        params: {},
      } as any,
      tsLs as any,
    );
    expect(tsLs.statusCode).toBe(200);
    expect(Array.isArray(tsLs.body.invitations)).toBe(true);

    const tsStats = mockRes();
    await invitesStatsRoute.routeHandler(
      {
        method: 'GET',
        headers: { authorization: `Bearer ${TS_TOKEN}` },
        query: {},
        params: {},
      } as any,
      tsStats as any,
    );
    expect(tsStats.statusCode).toBe(200);
    expect(typeof tsStats.body.stats.total).toBe('number');
  });

  // ── List / revoke / stats ───────────────────────────────────────────────────

  test('list / revoke / stats over minted codes', async () => {
    const a = await lib.createInvitation({ email: 'ls-a@test.dev' }, ADMIN_ID);
    const b = await lib.createInvitation({ email: 'ls-b@test.dev', orgName: 'LS B Org' }, ADMIN_ID);
    const expired = await lib.createInvitation({ email: 'ls-c@test.dev', expires: '1s' }, ADMIN_ID);
    // Force ls-c into the past so its status flips to expired.
    await sql`UPDATE invitation SET expires_at = now() - interval '1 second' WHERE id = ${expired.id}`;

    // List all (ls-a/b/expired + the codes minted by earlier tests).
    const all = await lib.listInvitations();
    expect(all.length).toBeGreaterThanOrEqual(3);
    const ids = all.map((v) => v.id);
    expect(ids).toContain(a.id);
    expect(ids).toContain(b.id);
    expect(ids).toContain(expired.id);

    // Code plaintext never appears in list views.
    for (const v of all) {
      expect(JSON.stringify(v)).not.toContain(a.code);
      expect(JSON.stringify(v)).not.toContain(b.code);
    }

    // Filter by status.
    const expiredOnly = await lib.listInvitations({ status: 'expired' });
    expect(expiredOnly.every((v) => v.status === 'expired')).toBe(true);
    expect(expiredOnly.map((v) => v.id)).toContain(expired.id);

    // Revoke b.
    const rev = await lib.revokeInvitation(b.id);
    expect(rev).not.toBeNull();
    expect(rev!.alreadyRevoked).toBe(false);
    const rev2 = await lib.revokeInvitation(b.id); // idempotent
    expect(rev2!.alreadyRevoked).toBe(true);
    const missing = await lib.revokeInvitation('nonexistent-id');
    expect(missing).toBeNull();

    // Stats counts are consistent with list.
    const stats = await lib.invitationStats();
    const views = await lib.listInvitations();
    expect(stats.total).toBe(views.length);
    expect(stats.pending + stats.used + stats.expired + stats.revoked).toBe(stats.total);
    expect(stats.revoked).toBeGreaterThanOrEqual(1);
  });

  // ── Input validation ────────────────────────────────────────────────────────

  test('createInvitation rejects bad email / maxUses / expires; metadata round-trips', async () => {
    await expect(lib.createInvitation({ email: 'not-an-email' }, ADMIN_ID)).rejects.toThrow();
    await expect(
      lib.createInvitation({ email: 'ok@test.dev', maxUses: 0 }, ADMIN_ID),
    ).rejects.toThrow();
    await expect(
      lib.createInvitation({ email: 'ok@test.dev', maxUses: 99999 }, ADMIN_ID),
    ).rejects.toThrow();
    await expect(
      lib.createInvitation({ email: 'ok@test.dev', expires: '30z' }, ADMIN_ID),
    ).rejects.toThrow();
    await expect(
      lib.createInvitation({ email: 'ok@test.dev', expires: '2000-01-01' }, ADMIN_ID),
    ).rejects.toThrow();

    const ok = await lib.createInvitation(
      { email: 'OK@Test.Dev', orgName: '  Trim Me  ', note: 'hi' },
      ADMIN_ID,
    );
    expect(ok.email).toBe('ok@test.dev'); // normalized
    expect(ok.metadata).toEqual({ orgName: 'Trim Me', note: 'hi' });

    // note-only metadata (no orgName -> user-only provisioning, but metadata kept).
    const noteOnly = await lib.createInvitation(
      { email: 'note@test.dev', note: 'just a note' },
      ADMIN_ID,
    );
    expect(noteOnly.metadata).toEqual({ note: 'just a note' });
  });
});
