// INV-1 (KEH-178) — REAL-Postgres integration test for the invite-only
// registration gate + org provisioning callback.
//
// Runs the FULL stack: real migrations (including 0024, which this slice
// ships but never executes against prod), the real Better Auth assembly from
// src/lib/auth.ts (inviteOnly plugin mounted), real auth.handler requests,
// and asserts against real rows. The Google token exchange is the only seam
// mocked (global fetch), so the OAuth chain is exercised end-to-end except
// Google's own servers.
//
// Skip-guarded: CI has no Postgres, so without ARCOPS_TEST_PG_URL the whole
// describe skips and CI behavior is unchanged. Locally:
//
//   bun scripts/run-with-disposable-postgres.ts -- bun test src/lib/auth.invite-only.pg.test.ts
//
// NO mock.module here — sibling test files mock @/db/client per-file; this one
// deliberately does not. App modules are dynamic-imported only AFTER env is
// pointed at the scratch database (src/db/client.ts reads DATABASE_URL at
// import time and throws when missing). Run this file ALONE (bun shares one
// module registry across test files in a run).

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

const BASE = 'http://localhost:3000';

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

// Unsigned JWT with the claims BA's google.getUserInfo decodes (no signature
// verification on this path — verifyIdToken is only used by id-token sign-in).
function fakeIdToken(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'RS256', kid: 'fake' })}.${b64(claims)}.fakesig`;
}

describePg('INV-1 invite-only gate + org provisioning — real Postgres', () => {
  let sql: postgres.Sql;
  let appClient: postgres.Sql | undefined;
  let auth: (typeof import('@/lib/auth'))['auth'];
  let provisionOrgForInvitation: (typeof import('@/lib/invite-provisioning'))['provisionOrgForInvitation'];
  let realFetch: typeof fetch;
  const otpByEmail = new Map<string, string>();

  const ADMIN_ID = 'invite-admin-user';
  const ADMIN_EMAIL = 'invite-admin@test.dev';
  const ADMIN_ORG = 'arco-labs-org-id';

  // Deterministic codes; only their hashes reach the DB (as in prod).
  const CODE_GOOD = 'goodcode0000000000000000000001';
  const CODE_EXPIRED = 'expired0000000000000000000001';
  const CODE_REVOKED = 'revoked0000000000000000000001';
  const CODE_MULTI = 'multicode000000000000000000001';
  const CODE_ORGLESS = 'orgless0000000000000000000001';
  const CODE_OAUTH = 'oauthcode000000000000000000001';
  const CODE_ADMINMADE = 'adminmade00000000000000000001';

  async function seedInvitation(args: {
    code: string;
    email: string;
    expiresAt: Date;
    revokedAt?: Date | null;
    maxUses?: number;
    metadata?: string | null;
  }): Promise<string> {
    const id = crypto.randomUUID();
    await sql`
      INSERT INTO invitation (id, email, code_hash, invited_by, max_uses, use_count, expires_at, created_at, revoked_at, metadata)
      VALUES (
        ${id}, ${args.email}, ${sha256(args.code)}, ${ADMIN_ID},
        ${args.maxUses ?? 1}, 0, ${args.expiresAt}, now(),
        ${args.revokedAt ?? null}, ${args.metadata ?? null}
      )
    `;
    return id;
  }

  async function callAuth(
    path: string,
    opts: { method?: string; body?: unknown; cookie?: string } = {},
  ): Promise<{ status: number; body: any; headers: Headers }> {
    const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
    const headers: Record<string, string> = { origin: BASE };
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (opts.cookie) headers.cookie = opts.cookie;
    const res = await auth.handler(
      new Request(`${BASE}/api/auth${path}`, {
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
    // getSetCookie() (undici) keeps individual Set-Cookie lines separate.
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

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.BETTER_AUTH_URL = BASE;
    process.env.BETTER_AUTH_SECRET = 'invite-only-integration-test-secret-0001';
    process.env.GOOGLE_OAUTH_CID = 'test-google-cid';
    process.env.GOOGLE_OAUTH_SECRET = 'test-google-secret';
    process.env.AUTH_EMAIL_WEBHOOK_URL = 'http://auth-email.test/send';
    process.env.INVITE_ADMIN_ORG_SLUG = 'arco-labs';
    delete process.env.PLATFORM_ADMIN_ORG_ID;
    delete process.env.ARCOPS_PLATFORM_ADMIN_BA_IDS;
    delete process.env.ARCOPS_SELF_HOSTED;
    delete process.env.RESEND_API_KEY;
    delete process.env.INVITE_ONLY; // default OFF — hard acceptance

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

    // Bootstrap org + its owner (the invite admin).
    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${ADMIN_ORG}, 'Arco Labs', 'arco-labs', now())
    `;
    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES (${ADMIN_ID}, 'Invite Admin', ${ADMIN_EMAIL}, true, now(), now())
    `;
    await sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at)
      VALUES ('mem-admin-1', ${ADMIN_ORG}, ${ADMIN_ID}, 'owner', now())
    `;

    const future = new Date(Date.now() + 7 * 86400_000);
    const past = new Date(Date.now() - 86400_000);
    await seedInvitation({
      code: CODE_GOOD,
      email: 'redeemer@test.dev',
      expiresAt: future,
      metadata: JSON.stringify({ orgName: 'Redeemer Org', orgSlug: 'redeemer-org' }),
    });
    await seedInvitation({ code: CODE_EXPIRED, email: 'exp@test.dev', expiresAt: past });
    await seedInvitation({
      code: CODE_REVOKED,
      email: 'rev@test.dev',
      expiresAt: future,
      revokedAt: new Date(),
    });
    await seedInvitation({
      code: CODE_MULTI,
      email: 'multi@test.dev',
      expiresAt: future,
      maxUses: 2,
    });
    await seedInvitation({ code: CODE_ORGLESS, email: 'orgless@test.dev', expiresAt: future });
    await seedInvitation({
      code: CODE_OAUTH,
      email: 'oauth-user@test.dev',
      expiresAt: future,
      metadata: JSON.stringify({ orgName: 'OAuth Org' }),
    });

    // Real app graph, imported only now that env points at scratch.
    ({ auth } = await import('@/lib/auth'));
    ({ provisionOrgForInvitation } = await import('@/lib/invite-provisioning'));
    const { db } = await import('@/db/client');
    appClient = (db as any).$client;

    // Mock ONLY Google's token endpoint; everything else hits the real stack.
    // The OAuth identity varies by the callback `code` so tests can drive
    // several distinct Google accounts through the flow.
    const OAUTH_IDENTITIES: Record<string, { sub: string; email: string; name: string }> = {
      'fake-oauth-code': {
        sub: 'google-sub-oauth-user',
        email: 'oauth-user@test.dev',
        name: 'OAuth User',
      },
      'fake-oauth-code-2': {
        sub: 'google-sub-second',
        email: 'oauth-second@test.dev',
        name: 'Second',
      },
      'fake-oauth-code-3': {
        sub: 'google-sub-third',
        email: 'oauth-third@test.dev',
        name: 'Third',
      },
    };
    realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      // betterFetch hands fetch a URL instance, not a string.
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
        const code = new URLSearchParams(bodyStr).get('code') ?? 'fake-oauth-code';
        const identity = OAUTH_IDENTITIES[code] ?? OAUTH_IDENTITIES['fake-oauth-code'];
        return new Response(
          JSON.stringify({
            access_token: 'fake-access-token',
            expires_in: 3600,
            token_type: 'Bearer',
            id_token: fakeIdToken({
              iss: 'https://accounts.google.com',
              aud: 'test-google-cid',
              sub: identity.sub,
              email: identity.email,
              name: identity.name,
              email_verified: true,
              iat: Math.floor(Date.now() / 1000),
              exp: Math.floor(Date.now() / 1000) + 3600,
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
    await appClient?.end({ timeout: 2 }).catch(() => {});
    await sql?.end({ timeout: 2 }).catch(() => {});
  });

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

  // ── 0. INVITE_ONLY default OFF: zero behavior change (hard acceptance) ────

  test('password signup stays disabled; password sign-in rejects OTP-only and unknown accounts', async () => {
    try {
      for (const inviteOnly of [false, true]) {
        if (inviteOnly) process.env.INVITE_ONLY = '1';
        else delete process.env.INVITE_ONLY;

        const signup = await callAuth('/sign-up/email', {
          body: {
            email: `password-signup-${inviteOnly}@test.dev`,
            password: 'password-123456',
            name: 'Password',
          },
        });
        expect(signup.status).toBe(400);
        expect(signup.body.code).toBe('EMAIL_PASSWORD_SIGN_UP_DISABLED');

        // OTP-only account has no `credential` row -> 401 and no session cookie.
        const otpOnlySignin = await callAuth('/sign-in/email', {
          body: { email: ADMIN_EMAIL, password: 'password-123456' },
        });
        expect(otpOnlySignin.status).toBe(401);
        expect(otpOnlySignin.body.code).toBe('INVALID_EMAIL_OR_PASSWORD');
        expect(setCookieHeader(otpOnlySignin)).not.toContain('arcops.session_token=');

        // Unknown email -> 401 and no session cookie.
        const unknownSignin = await callAuth('/sign-in/email', {
          body: { email: 'nonexistent-reviewer@test.dev', password: 'password-123456' },
        });
        expect(unknownSignin.status).toBe(401);
        expect(unknownSignin.body.code).toBe('INVALID_EMAIL_OR_PASSWORD');
        expect(setCookieHeader(unknownSignin)).not.toContain('arcops.session_token=');
      }
    } finally {
      delete process.env.INVITE_ONLY;
    }
  });

  test('pre-provisioned credential account signs in with password under INVITE_ONLY off and on', async () => {
    const reviewerUserId = 'provisioned-reviewer-user';
    const reviewerEmail = 'provisioned-reviewer@test.dev';
    const reviewerPassword = 'Reviewer-Password-2026!';
    const ctx = await auth.$context;
    const passwordHash = await ctx.password.hash(reviewerPassword);

    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES (${reviewerUserId}, 'Arcops Reviewer', ${reviewerEmail}, true, now(), now())
    `;
    await sql`
      INSERT INTO account (id, account_id, provider_id, user_id, password, created_at, updated_at)
      VALUES (${crypto.randomUUID()}, ${reviewerUserId}, 'credential', ${reviewerUserId}, ${passwordHash}, now(), now())
    `;

    try {
      for (const inviteOnly of [false, true]) {
        if (inviteOnly) process.env.INVITE_ONLY = '1';
        else delete process.env.INVITE_ONLY;

        const wrongPw = await callAuth('/sign-in/email', {
          body: { email: reviewerEmail, password: 'wrong-password-123' },
        });
        expect(wrongPw.status).toBe(401);
        expect(wrongPw.body.code).toBe('INVALID_EMAIL_OR_PASSWORD');
        expect(setCookieHeader(wrongPw)).not.toContain('arcops.session_token=');

        const ok = await callAuth('/sign-in/email', {
          body: { email: reviewerEmail, password: reviewerPassword },
        });
        expect(ok.status).toBe(200);
        expect(ok.body.user.email).toBe(reviewerEmail);

        const cookies = setCookieHeader(ok);
        expect(cookies).toContain('arcops.session_token=');
        expect(cookies).toContain('arcops_logged_in=1');

        const sessionRes = await callAuth('/get-session', { cookie: cookies });
        expect(sessionRes.status).toBe(200);
        expect(sessionRes.body?.user?.id).toBe(reviewerUserId);
      }
    } finally {
      delete process.env.INVITE_ONLY;
    }
  });

  test('INVITE_ONLY off (default): signup without code succeeds, config reports disabled', async () => {
    const signup = await signInWithOtp('free-signup@test.dev');
    expect(signup.status).toBe(200);
    expect(signup.body.user.email).toBe('free-signup@test.dev');

    const config = await callAuth('/invite-only/config');
    expect(config.status).toBe(200);
    expect(config.body).toEqual({ enabled: false });

    const validate = await callAuth('/invite-only/validate', { body: { code: 'garbage' } });
    expect(validate.status).toBe(200);
    expect(validate.body.valid).toBe(false);
  });

  // ── 1. Email OTP gate semantics ───────────────────────────────────────────

  test('gate on: no code / bad / expired / revoked / email-mismatch all 403; validate endpoint agrees', async () => {
    process.env.INVITE_ONLY = '1';
    try {
      const noCode = await signInWithOtp('nocode@test.dev');
      expect(noCode.status).toBe(403);
      expect(noCode.body.code).toBe('INVITE_REQUIRED');

      const bad = await signInWithOtp('bad@test.dev', 'does-not-exist');
      expect(bad.status).toBe(403);
      expect(bad.body.code).toBe('INVALID_INVITE');

      const expired = await signInWithOtp('exp@test.dev', CODE_EXPIRED);
      expect(expired.status).toBe(403);
      expect(expired.body.code).toBe('INVITE_EXPIRED');

      const revoked = await signInWithOtp('rev@test.dev', CODE_REVOKED);
      expect(revoked.status).toBe(403);
      expect(revoked.body.code).toBe('INVALID_INVITE');

      const mismatch = await signInWithOtp('someone-else@test.dev', CODE_GOOD);
      expect(mismatch.status).toBe(403);
      expect(mismatch.body.code).toBe('EMAIL_MISMATCH');

      // Config endpoint reports the live gate state (F3-R's login page reads it).
      const configOn = await callAuth('/invite-only/config');
      expect(configOn.status).toBe(200);
      expect(configOn.body).toEqual({ enabled: true });

      // Public validate endpoint: the pre-signup UX seam (F3-R consumes it).
      const ok = await callAuth('/invite-only/validate', { body: { code: CODE_GOOD } });
      expect(ok.status).toBe(200);
      expect(ok.body.valid).toBe(true);
      expect(ok.body.expiresAt).toBeTruthy();
      const badV = await callAuth('/invite-only/validate', { body: { code: CODE_REVOKED } });
      expect(badV.body.valid).toBe(false);

      // The failed attempts above must NOT have consumed the code.
      const stillValid = await callAuth('/invite-only/validate', { body: { code: CODE_GOOD } });
      expect(stillValid.body.valid).toBe(true);
    } finally {
      delete process.env.INVITE_ONLY;
    }
  });

  test('a pending organization invitation admits a new passwordless user through the invite-only gate', async () => {
    process.env.INVITE_ONLY = '1';
    const invitationId = 'organization-invitation-pending-user';
    try {
      await sql`
        INSERT INTO invitation
          (id, email, organization_id, role, status, inviter_id, expires_at, created_at)
        VALUES
          (${invitationId}, 'pending-member@test.dev', ${ADMIN_ORG}, 'member',
           'pending', ${ADMIN_ID}, now() + interval '7 days', now())
      `;

      const signup = await signInWithOtp('pending-member@test.dev');
      expect(signup.status).toBe(200);
      const userId = signup.body.user.id;
      expect(await sql`SELECT id FROM "user" WHERE id = ${userId}`).toHaveLength(1);
      expect(
        await sql`
        SELECT id FROM member WHERE organization_id = ${ADMIN_ORG} AND user_id = ${userId}
      `,
      ).toHaveLength(0);

      const accepted = await callAuth('/organization/accept-invitation', {
        body: { invitationId },
        cookie: setCookieHeader(signup),
      });
      expect(accepted.status).toBe(200);
      const memberships = await sql`
        SELECT role FROM member WHERE organization_id = ${ADMIN_ORG} AND user_id = ${userId}
      `;
      expect(memberships).toHaveLength(1);
      expect(memberships[0].role).toBe('member');
    } finally {
      delete process.env.INVITE_ONLY;
    }
  });

  // ── 2. Redemption + org provisioning ──────────────────────────────────────

  test('valid code: signup succeeds, invitation consumed, org + owner membership provisioned; replay rejected', async () => {
    process.env.INVITE_ONLY = '1';
    try {
      const signup = await signInWithOtp('redeemer@test.dev', CODE_GOOD);
      expect(signup.status).toBe(200);
      const userId = signup.body.user.id;

      const [inv] = await sql`
        SELECT use_count, used_by, used_at FROM invitation WHERE code_hash = ${sha256(CODE_GOOD)}
      `;
      expect(inv.use_count).toBe(1);
      expect(inv.used_by).toBe(userId);
      expect(inv.used_at).not.toBeNull();

      const orgs = await sql`
        SELECT id, name, slug, metadata FROM organization WHERE slug = 'redeemer-org'
      `;
      expect(orgs).toHaveLength(1);
      expect(orgs[0].name).toBe('Redeemer Org');
      expect(JSON.parse(orgs[0].metadata).provisionedByInvitationId).toBeTruthy();

      const members = await sql`
        SELECT role FROM member WHERE organization_id = ${orgs[0].id} AND user_id = ${userId}
      `;
      expect(members).toHaveLength(1);
      expect(members[0].role).toBe('owner');

      // Code consumed -> replay rejected.
      const replay = await signInWithOtp('redeemer2@test.dev', CODE_GOOD);
      expect(replay.status).toBe(403);
      expect(replay.body.code).toBe('INVITE_EXHAUSTED');
    } finally {
      delete process.env.INVITE_ONLY;
    }
  });

  test('provisioning is idempotent on the invitation id (function-level replay)', async () => {
    const [inv] = (await sql`
      SELECT id, metadata FROM invitation WHERE code_hash = ${sha256(CODE_GOOD)}
    `) as unknown as { id: string; metadata: string | null }[];
    const first = await provisionOrgForInvitation({
      invitation: inv,
      user: { id: ADMIN_ID },
    });
    const second = await provisionOrgForInvitation({
      invitation: inv,
      user: { id: ADMIN_ID },
    });
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(second!.orgId).toBe(first!.orgId);
    expect(second!.created).toBe(false);
    const orgs = await sql`SELECT id FROM organization WHERE slug = 'redeemer-org'`;
    expect(orgs).toHaveLength(1);
    // ensureMember on replay does not duplicate the row.
    const members = await sql`
      SELECT id FROM member WHERE organization_id = ${first!.orgId} AND user_id = ${ADMIN_ID}
    `;
    expect(members).toHaveLength(1);
  });

  test('code without metadata.orgName: user created, NO org born (arco.video shape)', async () => {
    process.env.INVITE_ONLY = '1';
    try {
      const before = await sql`SELECT count(*)::int AS n FROM organization`;
      const signup = await signInWithOtp('orgless@test.dev', CODE_ORGLESS);
      expect(signup.status).toBe(200);
      const after = await sql`SELECT count(*)::int AS n FROM organization`;
      expect(after[0].n).toBe(before[0].n);
      // ...but the invitation was still consumed.
      const [inv] = await sql`
        SELECT use_count FROM invitation WHERE code_hash = ${sha256(CODE_ORGLESS)}
      `;
      expect(inv.use_count).toBe(1);
    } finally {
      delete process.env.INVITE_ONLY;
    }
  });

  test('multi-use code: first redemption decrements (use_count 1 < max 2, stays valid), email binding blocks other addresses', async () => {
    process.env.INVITE_ONLY = '1';
    try {
      const signup = await signInWithOtp('multi@test.dev', CODE_MULTI);
      expect(signup.status).toBe(200);

      const [inv] = await sql`
        SELECT use_count, max_uses, used_at FROM invitation WHERE code_hash = ${sha256(CODE_MULTI)}
      `;
      expect(inv.use_count).toBe(1);
      expect(inv.max_uses).toBe(2);
      expect(inv.used_at).toBeNull(); // not fully consumed

      // Still valid for the validate endpoint.
      const v = await callAuth('/invite-only/validate', { body: { code: CODE_MULTI } });
      expect(v.body.valid).toBe(true);

      // ...but bound to the original email: a different address cannot spend
      // the second use (plugin email binding — see PR audit notes).
      const other = await signInWithOtp('multi-other@test.dev', CODE_MULTI);
      expect(other.status).toBe(403);
      expect(other.body.code).toBe('EMAIL_MISMATCH');
    } finally {
      delete process.env.INVITE_ONLY;
    }
  });

  // ── 3. OAuth path (shim — decision B) ─────────────────────────────────────

  // Drive a complete OAuth round trip: BA's /sign-in/social initiation (real
  // state cookie) -> /callback/google with the given provider code and,
  // optionally, the ba-invite-code cookie F3-R's login page sets.
  async function driveOAuthCallback(args: {
    oauthCode: string;
    inviteCookie?: string;
  }): Promise<{ status: number; body: any; headers: Headers }> {
    const init = await callAuth('/sign-in/social', {
      body: { provider: 'google', callbackURL: `${BASE}/` },
    });
    expect(init.status).toBe(200);
    const state = new URL(init.body.url).searchParams.get('state')!;
    expect(state).toBeTruthy();
    const cookie = [setCookieHeader(init), args.inviteCookie].filter(Boolean).join('; ');
    return callAuth(`/callback/google?code=${args.oauthCode}&state=${state}`, { cookie });
  }

  test('OAuth gate: new account without code -> 403 INVITE_REQUIRED + rolled back; bad code -> 403 INVALID_INVITE + rolled back', async () => {
    process.env.INVITE_ONLY = '1';
    try {
      const bare = await driveOAuthCallback({ oauthCode: 'fake-oauth-code-3' });
      expect(bare.status).toBe(403);
      expect(bare.body.code).toBe('INVITE_REQUIRED');
      // Rollback: the just-created user (and its account/session) is gone.
      expect(await sql`SELECT id FROM "user" WHERE email = 'oauth-third@test.dev'`).toHaveLength(0);

      const bad = await driveOAuthCallback({
        oauthCode: 'fake-oauth-code-2',
        inviteCookie: 'ba-invite-code=does-not-exist',
      });
      expect(bad.status).toBe(403);
      expect(bad.body.code).toBe('INVALID_INVITE');
      expect(await sql`SELECT id FROM "user" WHERE email = 'oauth-second@test.dev'`).toHaveLength(
        0,
      );
    } finally {
      delete process.env.INVITE_ONLY;
    }
  });

  test('OAuth full chain: shim consumes atomically, provisions org, lets returning users in, rejects replays', async () => {
    process.env.INVITE_ONLY = '1';
    try {
      // 1. New account WITH a valid code: the full chain succeeds.
      const cb = await driveOAuthCallback({
        oauthCode: 'fake-oauth-code',
        inviteCookie: `ba-invite-code=${CODE_OAUTH}`,
      });
      expect(cb.status).toBe(302);

      const users = await sql`SELECT id, email FROM "user" WHERE email = 'oauth-user@test.dev'`;
      expect(users).toHaveLength(1);
      const accounts = await sql`
        SELECT provider_id FROM account WHERE user_id = ${users[0].id} AND provider_id = 'google'
      `;
      expect(accounts).toHaveLength(1);

      // 2. F1 fixed: the invitation IS consumed on the OAuth path (single-use:
      //    count 1, used_by/at stamped by the atomic UPDATE).
      const [inv] = await sql`
        SELECT use_count, used_by, used_at FROM invitation WHERE code_hash = ${sha256(CODE_OAUTH)}
      `;
      expect(inv.use_count).toBe(1);
      expect(inv.used_by).toBe(users[0].id);
      expect(inv.used_at).not.toBeNull();

      // 3. onInvitationUsed semantics hold on the OAuth path: org born with
      //    the redeemer as owner.
      const oauthOrgs = await sql`SELECT id FROM organization WHERE name = 'OAuth Org'`;
      expect(oauthOrgs).toHaveLength(1);
      const members = await sql`
        SELECT role FROM member WHERE organization_id = ${oauthOrgs[0].id} AND user_id = ${users[0].id}
      `;
      expect(members).toHaveLength(1);
      expect(members[0].role).toBe('owner');

      // 4. F2 fixed: a RETURNING OAuth user (the account exists now) signs in
      //    WITHOUT a code — the gate discriminates by account existence.
      const returning = await driveOAuthCallback({ oauthCode: 'fake-oauth-code' });
      expect(returning.status).toBe(302);

      // 5. Replay: a SECOND new account presenting the same single-use code is
      //    rejected and rolled back.
      const replay = await driveOAuthCallback({
        oauthCode: 'fake-oauth-code-2',
        inviteCookie: `ba-invite-code=${CODE_OAUTH}`,
      });
      expect(replay.status).toBe(403);
      expect(replay.body.code).toBe('INVALID_INVITE');
      expect(await sql`SELECT id FROM "user" WHERE email = 'oauth-second@test.dev'`).toHaveLength(
        0,
      );
    } finally {
      delete process.env.INVITE_ONLY;
    }
  });

  // ── 4. Admin endpoint authorization model ─────────────────────────────────

  test('admin endpoints: no session -> 401, non-admin session -> 403, arco-labs owner -> 200 creates code', async () => {
    // Non-admin user: signed up while the gate is OFF (no code needed).
    const peasant = await signInWithOtp('peasant@test.dev');
    expect(peasant.status).toBe(200);
    const peasantCookies = setCookieHeader(peasant);

    const noSession = await callAuth('/invite-only/create', {
      body: { email: 'x@test.dev', sendEmail: false },
    });
    expect(noSession.status).toBe(401);

    const nonAdmin = await callAuth('/invite-only/create', {
      body: { email: 'x@test.dev', sendEmail: false },
      cookie: peasantCookies,
    });
    expect(nonAdmin.status).toBe(403);
    expect(nonAdmin.body.code).toBe('ADMIN_REQUIRED');

    // Admin (arco-labs owner) signs in through the same passwordless path.
    const signin = await signInWithOtp(ADMIN_EMAIL);
    expect(signin.status).toBe(200);
    const adminCookies = setCookieHeader(signin);

    const created = await callAuth('/invite-only/create', {
      body: {
        email: 'maden-by-admin@test.dev',
        sendEmail: false,
        metadata: { orgName: 'Admin Made Org' },
      },
      cookie: adminCookies,
    });
    expect(created.status).toBe(200);
    expect(created.body.code).toBeTruthy();
    expect(created.body.emailSent).toBe(false);
    const [row] = await sql`
      SELECT code_hash, invited_by, metadata FROM invitation WHERE id = ${created.body.id}
    `;
    expect(row.code_hash).toBe(sha256(created.body.code));
    expect(row.invited_by).toBe(ADMIN_ID);
    expect(JSON.parse(row.metadata).orgName).toBe('Admin Made Org');
    void CODE_ADMINMADE;
  });
});
