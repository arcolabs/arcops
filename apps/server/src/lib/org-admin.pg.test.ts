// KEH-197 - REAL-Postgres acceptance test for the org-admin wrap.
//
// Pins the wrap route's auth matrix + the create-reuse contract:
//   * AUTH MATRIX (spec acceptance): no token -> 401; org-scoped BA api-key ->
//     403 (human-only, mirrors site-move move_requires_human_admin); human
//     ts_ token -> 200; cross-tenant org invisible (GET lists only the caller's
//     owner/admin orgs - a non-member's org is never returned).
//   * CREATE REUSE: createOrg calls the plugin's auth.api.createOrganization
//     (system-action mode, body.userId). The org + owner member rows are written
//     by the plugin's own adapter, so an org born here is indistinguishable
//     from one the plugin's endpoint would produce - proven by the plugin's own
//     findOrganizationBySlug seeing it (a second create with the same slug
//     throws ORGANIZATION_ALREADY_EXISTS).
//
// Skip-guarded like invite-admin.pg.test.ts: CI has no Postgres, so without
// ARCOPS_TEST_PG_URL the whole describe skips. Run ALONE (bun shares one module
// registry across test files in a run):
//
//   bun scripts/run-with-disposable-postgres.ts -- bun test src/lib/org-admin.pg.test.ts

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

// A deterministic ts_ token seeded into api_tokens for the route HTTP test.
const TS_TOKEN = 'ts_orgadmintest_0000000000000000000000000000000000000000';
const TS_READ_TOKEN = 'ts_orgadminread_000000000000000000000000000000000000000';
// A deterministic BA api-key (plaintext) seeded into `apikey` for the
// human-only fail-closed route test. Stored as base64url(SHA-256(plaintext)),
// matching the plugin's defaultKeyHasher.
const BA_KEY_PLAIN = 'ba_orgadmintest_orgwritekey_000000000000000000000000000000';

describePg('KEH-197 org-admin wrap - real Postgres', () => {
  let sql: postgres.Sql;
  let auth: (typeof import('@/lib/auth'))['auth'];
  let lib: typeof import('@/lib/org-admin');
  let workspaceLib: typeof import('@/lib/workspace-onboarding');
  let orgsRoute: typeof import('@/routes/api/orgs/index');
  let siteRoute: typeof import('@/routes/api/sites/$id');

  const ADMIN_ID = 'org-admin-user';
  const ADMIN_EMAIL = 'org-admin@test.dev';
  const ADMIN_ORG = 'arco-labs-org-id'; // admin is OWNER here -> listed
  const MEMBER_ORG = 'member-org-id'; // admin is plain 'member' here -> NOT listed
  const OTHER_ORG = 'other-org-id'; // admin is NOT a member -> NOT listed (cross-tenant)
  const LEGACY_ADMIN_ID = 1101;
  const TEST_SITE_ID = 9101;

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
    process.env.BETTER_AUTH_SECRET = 'org-admin-integration-test-secret-0001';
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

    // Three orgs: one the admin owns, one they're a plain member of, one they
    // are not a member of at all (the cross-tenant invisibility case).
    await sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${ADMIN_ORG}, 'Arco Labs', 'arco-labs', now())`;
    await sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${MEMBER_ORG}, 'Member Org', 'member-org', now())`;
    await sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${OTHER_ORG}, 'Other Org', 'other-org', now())`;

    // BA user: owner of arco-labs, plain member of member-org, NOT in other-org.
    await sql`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (${ADMIN_ID}, 'Org Admin', ${ADMIN_EMAIL}, true, now(), now())`;
    await sql`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('mem-admin-1', ${ADMIN_ORG}, ${ADMIN_ID}, 'owner', now())`;
    // Migration 0032 added a deferred owner guard for every workspace. Keep the
    // plain-member case above while giving member-org its own owner.
    await sql`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES ('member-org-owner', 'Member Org Owner', 'member-owner@test.dev', true, now(), now())`;
    await sql`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('mem-member-owner', ${MEMBER_ORG}, 'member-org-owner', 'owner', now())`;
    await sql`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('mem-member-1', ${MEMBER_ORG}, ${ADMIN_ID}, 'member', now())`;
    // A second user owns other-org (so it exists + has an owner, but not our admin).
    await sql`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES ('other-owner', 'Other Owner', 'other@test.dev', true, now(), now())`;
    await sql`INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES ('mem-other-1', ${OTHER_ORG}, 'other-owner', 'owner', now())`;

    // Legacy user + M3 bridge + ts_ token + org binding for the route HTTP test.
    await sql`INSERT INTO users (id, email, name) VALUES (${LEGACY_ADMIN_ID}, 'legacy-org-admin@test.dev', 'Legacy Org Admin')`;
    await sql`INSERT INTO legacy_user_map (legacy_user_id, better_auth_user_id, migration_run) VALUES (${LEGACY_ADMIN_ID}, ${ADMIN_ID}, 'test')`;
    await sql`INSERT INTO legacy_token_org (token_user_id, org_id, migration_run) VALUES (${LEGACY_ADMIN_ID}, ${ADMIN_ORG}, 'test')`;
    await sql`INSERT INTO api_tokens (user_id, name, token_hash, scope) VALUES (${LEGACY_ADMIN_ID}, 'org-admin', ${sha256(TS_TOKEN)}, 'write')`;
    await sql`INSERT INTO api_tokens (user_id, name, token_hash, scope) VALUES (${LEGACY_ADMIN_ID}, 'org-admin-read', ${sha256(TS_READ_TOKEN)}, 'read')`;
    await sql`INSERT INTO sites (id, user_id, org_id, domain, name) VALUES (${TEST_SITE_ID}, ${LEGACY_ADMIN_ID}, ${ADMIN_ORG}, 'admin-site.test', 'Admin Site')`;

    const baKeyHash = createHash('sha256').update(BA_KEY_PLAIN).digest('base64url');
    await sql`INSERT INTO apikey (id, config_id, name, reference_id, key, enabled, rate_limit_enabled, permissions, created_at, updated_at)
      VALUES ('ba-key-orgwrite-1', 'default', 'org-write-key', ${ADMIN_ORG}, ${baKeyHash}, true, false,
        ${JSON.stringify({ arcops: ['read', 'write'] })}, now(), now())`;

    // Real app graph, imported only now that env points at the scratch database.
    auth = (await import('@/lib/auth')).auth;
    lib = await import('@/lib/org-admin');
    workspaceLib = await import('@/lib/workspace-onboarding');
    orgsRoute = await import('@/routes/api/orgs/index');
    siteRoute = await import('@/routes/api/sites/$id');
  }, 60_000);

  afterAll(async () => {
    if (sql) await sql.end();
  });

  // ── Authz: requireOrgAdminActor ────────────────────────────────────────────

  test('requireOrgAdminActor identifies ts_ and browser humans but rejects BA keys', async () => {
    const admin = await lib.requireOrgAdminActor({
      apiKey: { id: '1', scope: 'write', source: 'ts-token' },
      user: { userId: LEGACY_ADMIN_ID },
    });
    expect(admin).not.toBeNull();
    expect(admin!.source).toBe('ts-token');
    expect(admin!.baUserId).toBe(ADMIN_ID);

    // Browser/CF-Access path: no apiKey, a legacy users.id from the CF session.
    const browser = await lib.requireOrgAdminActor({
      user: { userId: LEGACY_ADMIN_ID },
    });
    expect(browser).not.toBeNull();
    expect(browser!.source).toBe('browser');
    expect(browser!.baUserId).toBe(ADMIN_ID);

    // New Better Auth users do not necessarily have a legacy users.id bridge.
    // Their canonical BA identity is sufficient on the browser-session path.
    const baOnlyBrowser = await lib.requireOrgAdminActor({
      user: { baUserId: ADMIN_ID, userId: null },
    });
    expect(baOnlyBrowser).toEqual({
      baUserId: ADMIN_ID,
      actor: `browser:ba-user:${ADMIN_ID}`,
      source: 'browser',
    });

    // BA api-key is rejected even when its org IS the admin's own org - the key
    // carries no attributable user, so there is no BA user to list/create for
    // (human-only, mirrors site-move move_requires_human_admin).
    const baAdminOrg = await lib.requireOrgAdminActor({
      apiKey: { id: 'k1', scope: 'write', source: 'ba-key' },
      org: { orgId: ADMIN_ORG },
    });
    expect(baAdminOrg).toBeNull();

    // Legacy user with no M3 mapping -> null (fail-closed).
    const noMapping = await lib.requireOrgAdminActor({
      apiKey: { id: '2', scope: 'write', source: 'ts-token' },
      user: { userId: 999999 },
    });
    expect(noMapping).toBeNull();
  });

  test('requireCurrentOrgAdminActor requires owner/admin membership in the request org', async () => {
    const owner = await lib.requireCurrentOrgAdminActor({
      user: { baUserId: ADMIN_ID, userId: null },
      org: { orgId: ADMIN_ORG },
    });
    expect(owner).toMatchObject({
      baUserId: ADMIN_ID,
      orgId: ADMIN_ORG,
      role: 'owner',
      source: 'browser',
    });

    const plainMember = await lib.requireCurrentOrgAdminActor({
      user: { baUserId: ADMIN_ID, userId: null },
      org: { orgId: MEMBER_ORG },
    });
    expect(plainMember).toBeNull();

    const crossOrg = await lib.requireCurrentOrgAdminActor({
      user: { baUserId: ADMIN_ID, userId: null },
      org: { orgId: OTHER_ORG },
    });
    expect(crossOrg).toBeNull();

    const legacyTokenOwner = await lib.requireCurrentOrgAdminActor({
      apiKey: { id: '1', scope: 'write', source: 'ts-token' },
      user: { userId: LEGACY_ADMIN_ID },
      org: { orgId: ADMIN_ORG },
    });
    expect(legacyTokenOwner).toMatchObject({
      baUserId: ADMIN_ID,
      orgId: ADMIN_ORG,
      role: 'owner',
      source: 'ts-token',
    });

    const baKey = await lib.requireCurrentOrgAdminActor({
      apiKey: { id: 'k1', scope: 'write', source: 'ba-key' },
      org: { orgId: ADMIN_ORG },
    });
    expect(baKey).toBeNull();
  });

  test('requireCurrentOrgAdminOrAdminApiKeyActor allows unrestricted owner/admin-minted write keys and rejects others', async () => {
    const allowed = await lib.requireCurrentOrgAdminOrAdminApiKeyActor({
      apiKey: { id: 'k-owner', scope: 'write', source: 'ba-key', createdByUserId: ADMIN_ID },
      org: { orgId: ADMIN_ORG, siteConstraint: null, siteConstraints: null, source: 'ba-key' },
    });
    expect(allowed).toMatchObject({
      baUserId: ADMIN_ID,
      orgId: ADMIN_ORG,
      role: 'owner',
      source: 'ba-key',
    });

    // Creator is plain member in MEMBER_ORG -> denied.
    const memberCreator = await lib.requireCurrentOrgAdminOrAdminApiKeyActor({
      apiKey: { id: 'k-member', scope: 'write', source: 'ba-key', createdByUserId: ADMIN_ID },
      org: { orgId: MEMBER_ORG, siteConstraint: null, siteConstraints: null, source: 'ba-key' },
    });
    expect(memberCreator).toBeNull();

    // Cross-org creator -> denied.
    const crossOrgCreator = await lib.requireCurrentOrgAdminOrAdminApiKeyActor({
      apiKey: { id: 'k-cross', scope: 'send', source: 'ba-key', createdByUserId: ADMIN_ID },
      org: { orgId: OTHER_ORG, siteConstraint: null, siteConstraints: null, source: 'ba-key' },
    });
    expect(crossOrgCreator).toBeNull();

    // Unattributed / site-constrained / read-only -> denied.
    expect(
      await lib.requireCurrentOrgAdminOrAdminApiKeyActor({
        apiKey: { id: 'k-unattr', scope: 'write', source: 'ba-key', createdByUserId: null },
        org: { orgId: ADMIN_ORG, siteConstraint: null, siteConstraints: null, source: 'ba-key' },
      }),
    ).toBeNull();
    expect(
      await lib.requireCurrentOrgAdminOrAdminApiKeyActor({
        apiKey: { id: 'k-site', scope: 'write', source: 'ba-key', createdByUserId: ADMIN_ID },
        org: { orgId: ADMIN_ORG, siteConstraint: 1, siteConstraints: [1], source: 'ba-key' },
      }),
    ).toBeNull();
    expect(
      await lib.requireCurrentOrgAdminOrAdminApiKeyActor({
        apiKey: { id: 'k-read', scope: 'read', source: 'ba-key', createdByUserId: ADMIN_ID },
        org: { orgId: ADMIN_ORG, siteConstraint: null, siteConstraints: null, source: 'ba-key' },
      }),
    ).toBeNull();
  });

  test('requirePlatformAdminActor uses the bootstrap admin org, not the active workspace', async () => {
    const platformAdmin = await lib.requirePlatformAdminActor({
      user: { baUserId: ADMIN_ID, userId: null },
      org: { orgId: MEMBER_ORG },
    });
    expect(platformAdmin).toMatchObject({
      baUserId: ADMIN_ID,
      source: 'browser',
    });

    const otherOrgOwner = await lib.requirePlatformAdminActor({
      user: { baUserId: 'other-owner', userId: null },
      org: { orgId: OTHER_ORG },
    });
    expect(otherOrgOwner).toBeNull();

    const baKey = await lib.requirePlatformAdminActor({
      apiKey: { id: 'k1', scope: 'write', source: 'ba-key' },
      org: { orgId: ADMIN_ORG },
    });
    expect(baKey).toBeNull();
  });

  test('site configuration requires write scope and an attributable workspace admin', async () => {
    const readKey = mockRes();
    await siteRoute.routeHandler(
      {
        method: 'PUT',
        headers: { authorization: `Bearer ${TS_READ_TOKEN}` },
        query: { id: String(TEST_SITE_ID) },
        body: { name: 'Must Not Change' },
      } as any,
      readKey as any,
    );
    expect(readKey.statusCode).toBe(403);
    expect(readKey.body.error.code).toBe('insufficient_scope');

    const baKey = mockRes();
    await siteRoute.routeHandler(
      {
        method: 'PUT',
        headers: { authorization: `Bearer ${BA_KEY_PLAIN}` },
        query: { id: String(TEST_SITE_ID) },
        body: { name: 'Must Not Change' },
      } as any,
      baKey as any,
    );
    expect(baKey.statusCode).toBe(403);
    expect(baKey.body.error.code).toBe('workspace_admin_required');

    const humanAdmin = mockRes();
    await siteRoute.routeHandler(
      {
        method: 'PUT',
        headers: { authorization: `Bearer ${TS_TOKEN}` },
        query: { id: String(TEST_SITE_ID) },
        body: { name: 'Admin Updated Site' },
      } as any,
      humanAdmin as any,
    );
    expect(humanAdmin.statusCode).toBe(200);
    expect(humanAdmin.body.site.name).toBe('Admin Updated Site');
  });

  test('workspace rename allows owner and denies plain-member or cross-org writes', async () => {
    const updated = await workspaceLib.updateWorkspaceName(
      ADMIN_ID,
      ADMIN_ORG,
      'Arco Labs Renamed',
    );
    expect(updated).toMatchObject({
      id: ADMIN_ORG,
      name: 'Arco Labs Renamed',
      slug: 'arco-labs',
      role: 'owner',
    });

    const memberDenied = await workspaceLib.updateWorkspaceName(
      ADMIN_ID,
      MEMBER_ORG,
      'Must Not Change',
    );
    expect(memberDenied).toBeNull();
    const [memberOrg] = await sql`SELECT name FROM organization WHERE id = ${MEMBER_ORG}`;
    expect(memberOrg.name).toBe('Member Org');

    const crossOrgDenied = await workspaceLib.updateWorkspaceName(
      ADMIN_ID,
      OTHER_ORG,
      'Must Not Change',
    );
    expect(crossOrgDenied).toBeNull();
    const [otherOrg] = await sql`SELECT name FROM organization WHERE id = ${OTHER_ORG}`;
    expect(otherOrg.name).toBe('Other Org');

    await workspaceLib.updateWorkspaceName(ADMIN_ID, ADMIN_ORG, 'Arco Labs');
  });

  // ── GET /api/orgs: list + cross-tenant invisibility ───────────────────────

  test('GET /api/orgs with ts_ admin -> 200; lists owner org, excludes plain-member + non-member orgs', async () => {
    const res = mockRes();
    await orgsRoute.routeHandler(
      {
        method: 'GET',
        headers: { authorization: `Bearer ${TS_TOKEN}` },
        query: {},
        params: {},
      } as any,
      res as any,
    );
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.body.orgs)).toBe(true);

    const slugs = res.body.orgs.map((o: any) => o.slug);
    expect(slugs).toContain('arco-labs'); // owner -> listed
    // Plain-'member' org is NOT administered by the caller -> excluded.
    expect(slugs).not.toContain('member-org');
    // Cross-tenant: the caller is not a member of other-org -> invisible.
    expect(slugs).not.toContain('other-org');

    // The owner row carries the caller's role.
    const arco = res.body.orgs.find((o: any) => o.slug === 'arco-labs');
    expect(arco.role).toBe('owner');
    expect(arco.id).toBe(ADMIN_ORG);
    expect(typeof arco.createdAt).toBe('string');
  });

  test('GET /api/orgs with NO token -> 401', async () => {
    const res = mockRes();
    await orgsRoute.routeHandler(
      { method: 'GET', headers: {}, query: {}, params: {} } as any,
      res as any,
    );
    expect(res.statusCode).toBe(401);
  });

  // ── POST /api/orgs: create + auth matrix ──────────────────────────────────

  test('POST /api/orgs with ts_ admin -> 201; org + owner member written by the plugin adapter', async () => {
    const res = mockRes();
    await orgsRoute.routeHandler(
      {
        method: 'POST',
        headers: { authorization: `Bearer ${TS_TOKEN}` },
        body: { name: 'Wrap Created Org', slug: 'wrap-created-org' },
        query: {},
        params: {},
      } as any,
      res as any,
    );
    expect(res.statusCode).toBe(201);
    expect(res.body.org.slug).toBe('wrap-created-org');
    expect(res.body.org.name).toBe('Wrap Created Org');
    expect(res.body.org.role).toBe('owner');
    expect(res.body.org.id).toBeTruthy();

    // The plugin adapter wrote the org row + the owner member row.
    const [orgRow] =
      await sql`SELECT id, name, slug FROM organization WHERE id = ${res.body.org.id}`;
    expect(orgRow).toBeTruthy();
    expect(orgRow.slug).toBe('wrap-created-org');
    const [memberRow] =
      await sql`SELECT role FROM member WHERE organization_id = ${res.body.org.id} AND user_id = ${ADMIN_ID}`;
    expect(memberRow).toBeTruthy();
    expect(memberRow.role).toBe('owner');

    // CREATE REUSE: the plugin's own findOrganizationBySlug sees the org we
    // just birthed (a second create with the same slug throws
    // ORGANIZATION_ALREADY_EXISTS) - proof it is indistinguishable from a
    // plugin-endpoint-created org, not a parallel drifting write.
    await expect(
      auth.api.createOrganization({
        body: { name: 'Dup', slug: 'wrap-created-org', userId: ADMIN_ID },
      }),
    ).rejects.toThrow();
  });

  test('POST /api/orgs derives slug from name when omitted', async () => {
    const res = mockRes();
    await orgsRoute.routeHandler(
      {
        method: 'POST',
        headers: { authorization: `Bearer ${TS_TOKEN}` },
        body: { name: 'Derived Slug Org' },
        query: {},
        params: {},
      } as any,
      res as any,
    );
    expect(res.statusCode).toBe(201);
    expect(res.body.org.slug).toBe('derived-slug-org');
  });

  test('POST /api/orgs with NO token -> 401', async () => {
    const res = mockRes();
    await orgsRoute.routeHandler(
      { method: 'POST', headers: {}, body: { name: 'No Token Org' }, query: {}, params: {} } as any,
      res as any,
    );
    expect(res.statusCode).toBe(401);
  });

  test('POST /api/orgs slug collision -> 409 org_already_exists', async () => {
    // member-org already exists (seeded). Creating with that slug must collide.
    const res = mockRes();
    await orgsRoute.routeHandler(
      {
        method: 'POST',
        headers: { authorization: `Bearer ${TS_TOKEN}` },
        body: { name: 'Member Org Dup', slug: 'member-org' },
        query: {},
        params: {},
      } as any,
      res as any,
    );
    expect(res.statusCode).toBe(409);
    expect(res.body.error.code).toBe('org_already_exists');
  });

  test('POST /api/orgs reserved INVITE_ADMIN_ORG_SLUG -> 403 reserved_slug', async () => {
    // INVITE_ADMIN_ORG_SLUG is configured as 'arco-labs'; self-service creation
    // of that slug (explicit or derived) must fail closed with 403 reserved_slug.
    const explicit = mockRes();
    await orgsRoute.routeHandler(
      {
        method: 'POST',
        headers: { authorization: `Bearer ${TS_TOKEN}` },
        body: { name: 'Arco Labs Dup', slug: 'arco-labs' },
        query: {},
        params: {},
      } as any,
      explicit as any,
    );
    expect(explicit.statusCode).toBe(403);
    expect(explicit.body.error.code).toBe('reserved_slug');

    const derived = mockRes();
    await orgsRoute.routeHandler(
      {
        method: 'POST',
        headers: { authorization: `Bearer ${TS_TOKEN}` },
        body: { name: 'Arco Labs' },
        query: {},
        params: {},
      } as any,
      derived as any,
    );
    expect(derived.statusCode).toBe(403);
    expect(derived.body.error.code).toBe('reserved_slug');
  });

  test('POST /api/orgs bad input -> 422 (empty name / bad slug)', async () => {
    const emptyName = mockRes();
    await orgsRoute.routeHandler(
      {
        method: 'POST',
        headers: { authorization: `Bearer ${TS_TOKEN}` },
        body: { name: '   ' },
        query: {},
        params: {},
      } as any,
      emptyName as any,
    );
    expect(emptyName.statusCode).toBe(422);
    expect(emptyName.body.error.code).toBe('invalid_input');

    const badSlug = mockRes();
    await orgsRoute.routeHandler(
      {
        method: 'POST',
        headers: { authorization: `Bearer ${TS_TOKEN}` },
        body: { name: 'Ok Name', slug: 'Bad Slug!' },
        query: {},
        params: {},
      } as any,
      badSlug as any,
    );
    expect(badSlug.statusCode).toBe(422);
    expect(badSlug.body.error.code).toBe('invalid_input');
  });

  // ── BA api-key -> 403 fail-closed on EVERY org-admin route ────────────────
  //
  // Seeds a REAL BA org-scoped write key whose referenceId IS the admin's own
  // org - the key verifies (so the 403 comes from the org-admin gate, not a bad
  // key), and both GET + POST reject it; the same routes still serve a ts_ admin.

  test('BA api-key (org = admin org, write scope) -> 403 on GET/POST; ts_ admin -> 200', async () => {
    const baHeaders = { authorization: `Bearer ${BA_KEY_PLAIN}` };

    // GET /api/orgs
    const get = mockRes();
    await orgsRoute.routeHandler(
      { method: 'GET', headers: baHeaders, query: {}, params: {} } as any,
      get as any,
    );
    expect(get.statusCode).toBe(403);
    expect(get.body.error.code).toBe('org_admin_required');

    // POST /api/orgs
    const post = mockRes();
    await orgsRoute.routeHandler(
      {
        method: 'POST',
        headers: baHeaders,
        body: { name: 'BA Key Org' },
        query: {},
        params: {},
      } as any,
      post as any,
    );
    expect(post.statusCode).toBe(403);
    expect(post.body.error.code).toBe('org_admin_required');

    // The same routes still serve a ts_ admin (the gate touches only the BA-key
    // path; ts_/browser behavior is unchanged).
    const tsGet = mockRes();
    await orgsRoute.routeHandler(
      {
        method: 'GET',
        headers: { authorization: `Bearer ${TS_TOKEN}` },
        query: {},
        params: {},
      } as any,
      tsGet as any,
    );
    expect(tsGet.statusCode).toBe(200);
    expect(Array.isArray(tsGet.body.orgs)).toBe(true);
  });

  // ── Round-trip: a POST-created org appears in a subsequent GET ─────────────

  test('POST-created org appears in a subsequent GET /api/orgs', async () => {
    const created = mockRes();
    await orgsRoute.routeHandler(
      {
        method: 'POST',
        headers: { authorization: `Bearer ${TS_TOKEN}` },
        body: { name: 'Round Trip Org', slug: 'round-trip-org' },
        query: {},
        params: {},
      } as any,
      created as any,
    );
    expect(created.statusCode).toBe(201);

    const listed = mockRes();
    await orgsRoute.routeHandler(
      {
        method: 'GET',
        headers: { authorization: `Bearer ${TS_TOKEN}` },
        query: {},
        params: {},
      } as any,
      listed as any,
    );
    expect(listed.statusCode).toBe(200);
    const slugs = listed.body.orgs.map((o: any) => o.slug);
    expect(slugs).toContain('round-trip-org');
    const rt = listed.body.orgs.find((o: any) => o.slug === 'round-trip-org');
    expect(rt.role).toBe('owner');
  });
});
