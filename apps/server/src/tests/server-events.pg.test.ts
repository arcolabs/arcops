// src/tests/server-events.pg.test.ts
//
// POST /api/sites/:id/events (token-authenticated server events) against real
// Postgres and the real auth stack (ts_ tokens + a Better Auth key; no auth
// mocking). Covers: auth failure, insufficient scope, wrong site (cross-org and single-site key), validation bounds, idempotent
// replay incl. a concurrent duplicate, key reuse conflict, and visitor
// stitching (session, visitor, product user, synthetic) without creating
// session rows or touching daily_stats.
//
// Requires ARCOPS_TEST_PG_URL (a throwaway Postgres). Absent -> skips.
//   bun scripts/run-with-disposable-postgres.ts -- \
//     bun test --timeout 20000 src/tests/server-events.pg.test.ts

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from './disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

describePg('server events endpoint - real Postgres', () => {
  let sql: postgres.Sql;
  let appClient: postgres.Sql | undefined;
  let routeHandler: (req: any, res: any) => Promise<unknown>;

  const ORG_A = 'org-srv-events-a';
  const ORG_B = 'org-srv-events-b';
  let siteA: number;
  let siteA2: number;
  let siteB: number;
  let writeTokenA: string;
  let readTokenA: string;
  let writeTokenB: string;
  let siteA2KeyA: string;

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.BETTER_AUTH_URL ||= 'http://localhost';
    process.env.BETTER_AUTH_SECRET ||= 'x'.repeat(32);
    process.env.SERVER_EVENTS_RATE_LIMIT_PER_MIN = '1000';
    delete process.env.TS_MAINTENANCE;

    sql = postgres(PG_URL!, { max: 2 });
    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const dir = path.join(import.meta.dir, '../db/migrations');
    for (const file of readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort()) {
      const migration = readFileSync(path.join(dir, file), 'utf8');
      for (const statement of migration.split('--> statement-breakpoint')) {
        if (statement.trim()) await sql.unsafe(statement.trim());
      }
    }

    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${ORG_A}, 'Srv Org A', 'srv-org-a', now()), (${ORG_B}, 'Srv Org B', 'srv-org-b', now())
    `;
    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES ('srv-owner-a', 'Owner A', 'srv-owner-a@test.dev', true, now(), now()),
             ('srv-owner-b', 'Owner B', 'srv-owner-b@test.dev', true, now(), now())
    `;
    await sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at)
      VALUES ('mem-srv-a', ${ORG_A}, 'srv-owner-a', 'owner', now()),
             ('mem-srv-b', ${ORG_B}, 'srv-owner-b', 'owner', now())
    `;
    const [userA] =
      await sql`INSERT INTO users (email, name) VALUES ('srv-a@test.dev', 'A') RETURNING id`;
    const [userB] =
      await sql`INSERT INTO users (email, name) VALUES ('srv-b@test.dev', 'B') RETURNING id`;
    await sql`
      INSERT INTO legacy_token_org (token_user_id, org_id, migration_run)
      VALUES (${userA.id}, ${ORG_A}, 'srv-events-test'), (${userB.id}, ${ORG_B}, 'srv-events-test')
    `;
    const rows = await sql`
      INSERT INTO sites (domain, name, org_id, user_id)
      VALUES ('srv-a.dev', 'A', ${ORG_A}, ${userA.id}),
             ('srv-a2.dev', 'A2', ${ORG_A}, ${userA.id}),
             ('srv-b.dev', 'B', ${ORG_B}, ${userB.id})
      RETURNING id, domain
    `;
    siteA = rows.find((r) => r.domain === 'srv-a.dev')!.id;
    siteA2 = rows.find((r) => r.domain === 'srv-a2.dev')!.id;
    siteB = rows.find((r) => r.domain === 'srv-b.dev')!.id;

    const { createToken } = await import('@/lib/api-tokens');
    writeTokenA = (await createToken(userA.id, 'srv-a-write', 'write')).plaintext;
    readTokenA = (await createToken(userA.id, 'srv-a-read', 'read')).plaintext;
    writeTokenB = (await createToken(userB.id, 'srv-b-write', 'write')).plaintext;

    const { auth, API_KEY_SCOPES } = await import('@/lib/auth');
    const constrained = await auth.api.createApiKey({
      body: {
        name: 'srv-a2-only-write',
        organizationId: ORG_A,
        userId: 'srv-owner-a',
        permissions: { arcops: [...API_KEY_SCOPES.write.arcops] },
        metadata: { siteId: siteA2 },
        rateLimitEnabled: false,
      },
    });
    siteA2KeyA = constrained.key;

    // Tracker state for stitching: one real visitor with two sessions, and a
    // second visitor already linked to product user 'u-linked'.
    await sql`
      INSERT INTO sessions (id, site_id, visitor_id, started_at, entry_page)
      VALUES ('sess-old', ${siteA}, 'vis-1', now() - interval '2 hours', '/'),
             ('sess-new', ${siteA}, 'vis-1', now() - interval '10 minutes', '/pricing'),
             ('sess-linked', ${siteA}, 'vis-linked', now() - interval '5 minutes', '/'),
             ('sess-b', ${siteB}, 'vis-b', now(), '/')
    `;
    const [linkedUser] = await sql`
      INSERT INTO product_users (site_id, external_id) VALUES (${siteA}, 'u-linked') RETURNING id
    `;
    await sql`
      INSERT INTO product_user_visitors (site_id, product_user_id, visitor_id)
      VALUES (${siteA}, ${linkedUser.id}, 'vis-linked')
    `;

    routeHandler = (await import('@/routes/api/sites/$id/events/index')).routeHandler;
    const client = await import('@/db/client');
    appClient = (client.db as any).$client;
  }, 60_000);

  afterAll(async () => {
    const closing = Promise.allSettled([appClient?.end({ timeout: 2 }), sql?.end({ timeout: 2 })]);
    await Promise.race([closing, new Promise((resolve) => setTimeout(resolve, 5_000))]);
  }, 10_000);

  function fakeRes() {
    const res: any = {
      statusCode: 0,
      headers: {} as Record<string, string>,
      body: undefined as any,
      setHeader(k: string, v: string) {
        res.headers[k.toLowerCase()] = v;
      },
      getHeader(k: string) {
        return res.headers[k.toLowerCase()];
      },
      status(n: number) {
        res.statusCode = n;
        return res;
      },
      json(o: unknown) {
        res.body = o;
        return res;
      },
      end() {
        return res;
      },
    };
    return res;
  }

  async function post(
    siteId: number,
    body: unknown,
    opts: { token?: string; cookie?: string } = {},
  ) {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      host: 'arcops.test',
    };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    if (opts.cookie) headers.cookie = opts.cookie;
    const req: any = {
      method: 'POST',
      url: `/api/sites/${siteId}/events`,
      headers,
      query: { id: String(siteId) },
      params: { id: String(siteId) },
      body,
      socket: { remoteAddress: '10.0.0.1' },
    };
    const res = fakeRes();
    await routeHandler(req, res);
    return res;
  }

  async function count(table: string, siteId: number) {
    const [row] = await sql.unsafe(`SELECT count(*)::int AS n FROM ${table} WHERE site_id = $1`, [
      siteId,
    ]);
    return row.n as number;
  }

  const ev = (key: string, extra: Record<string, unknown> = {}) => ({
    idempotency_key: key,
    name: 'pack_purchased',
    ...extra,
  });

  test('rejects missing, invalid, and insufficient credentials without writing', async () => {
    const before = await count('events', siteA);
    expect((await post(siteA, { events: [ev('auth-1')] })).statusCode).toBe(401);
    const bad = await post(siteA, { events: [ev('auth-1')] }, { token: 'ts_not_a_real_token' });
    expect(bad.statusCode).toBe(401);
    expect(bad.body.error.code).toBe('invalid_token');
    const read = await post(siteA, { events: [ev('auth-1')] }, { token: readTokenA });
    expect(read.statusCode).toBe(403);
    expect(read.body.error.code).toBe('insufficient_scope');
    expect(await count('events', siteA)).toBe(before);
    expect(await count('server_event_receipts', siteA)).toBe(0);
  });

  test('refuses other-org sites and sites outside a single-site key', async () => {
    const crossOrg = await post(siteA, { events: [ev('site-1')] }, { token: writeTokenB });
    expect(crossOrg.statusCode).toBe(404);
    const otherWay = await post(siteB, { events: [ev('site-1')] }, { token: writeTokenA });
    expect(otherWay.statusCode).toBe(404);
    const constrained = await post(siteA, { events: [ev('site-1')] }, { token: siteA2KeyA });
    expect(constrained.statusCode).toBe(403);
    expect(constrained.body.error.code).toBe('site_constraint_violation');
    expect(await count('events', siteB)).toBe(0);
    // The constrained key works on its own site.
    const own = await post(siteA2, { events: [ev('site-1')] }, { token: siteA2KeyA });
    expect(own.statusCode).toBe(200);
    expect(own.body.created).toBe(1);
  });

  test('validates at the boundary with 422 and writes nothing', async () => {
    const before = await count('events', siteA);
    const cases: unknown[] = [
      undefined,
      { events: [] },
      { events: [ev('v-1', { name: 'Pack Purchased' })] },
      { events: [ev('v-1', { name: 'x'.repeat(65) })] },
      { events: [{ name: 'pack_purchased' }] },
      { events: [ev('v-1', { props: { blob: 'x'.repeat(5000) } })] },
      { events: [ev('v-1', { occurred_at: new Date(Date.now() - 8 * 86400_000).toISOString() })] },
      { events: [ev('v-1', { occurred_at: new Date(Date.now() + 3600_000).toISOString() })] },
      { events: [ev('v-1', { amount_cents: 100 })] },
      { events: [ev('v-1'), ev('v-1')] },
      { events: Array.from({ length: 26 }, (_, i) => ev(`v-b-${i}`)) },
    ];
    for (const body of cases) {
      const res = await post(siteA, body, { token: writeTokenA });
      expect(res.statusCode).toBe(422);
      expect(res.body.error.code).toBe('invalid_events');
    }
    expect(await count('events', siteA)).toBe(before);
  });

  test('replays idempotently: retries and concurrent duplicates record one event', async () => {
    const body = {
      events: [
        ev('stripe:evt_1:pack_purchased', { props: { pack: 'starter', amount_cents: 499 } }),
      ],
    };
    const first = await post(siteA, body, { token: writeTokenA });
    expect(first.statusCode).toBe(200);
    expect(first.body).toMatchObject({ ok: true, created: 1, duplicates: 0 });
    const eventId = first.body.results[0].event_id;

    const again = await post(siteA, body, { token: writeTokenA });
    expect(again.statusCode).toBe(200);
    expect(again.body).toMatchObject({ created: 0, duplicates: 1 });
    expect(again.body.results[0]).toMatchObject({
      status: 'duplicate',
      event_id: eventId,
      visitor_id: first.body.results[0].visitor_id,
      session_id: first.body.results[0].session_id,
      attribution: first.body.results[0].attribution,
    });

    const concurrent = { events: [ev('stripe:evt_2:pack_purchased')] };
    const racers = await Promise.all(
      Array.from({ length: 5 }, () => post(siteA, concurrent, { token: writeTokenA })),
    );
    expect(racers.every((r) => r.statusCode === 200)).toBe(true);
    expect(racers.reduce((n, r) => n + r.body.created, 0)).toBe(1);

    const [{ n }] = await sql`
      SELECT count(*)::int AS n FROM server_event_receipts
      WHERE site_id = ${siteA} AND idempotency_key LIKE 'stripe:evt_%'
    `;
    expect(n).toBe(2);
    const [{ e }] = await sql`
      SELECT count(*)::int AS e FROM events WHERE site_id = ${siteA} AND name = 'pack_purchased'
        AND id IN (SELECT event_id FROM server_event_receipts WHERE idempotency_key LIKE 'stripe:evt_%')
    `;
    expect(e).toBe(2);
  });

  test('key reuse with a different payload is a 409 and rolls back the whole batch', async () => {
    const before = await count('events', siteA);
    const res = await post(
      siteA,
      {
        events: [
          ev('fresh-key-in-conflicting-batch'),
          ev('stripe:evt_1:pack_purchased', { props: { pack: 'pro' } }),
        ],
      },
      { token: writeTokenA },
    );
    expect(res.statusCode).toBe(409);
    expect(res.body.error.code).toBe('idempotency_conflict');
    expect(res.body.error.detail).toMatchObject({ idempotency_key: 'stripe:evt_1:pack_purchased' });
    expect(await count('events', siteA)).toBe(before);
    const [fresh] = await sql`
      SELECT 1 FROM server_event_receipts WHERE idempotency_key = 'fresh-key-in-conflicting-batch'
    `;
    expect(fresh).toBeUndefined();
  });

  test('stitches to tracker visitors without creating sessions or touching daily_stats', async () => {
    const sessionsBefore = await count('sessions', siteA);
    const statsBefore = await count('daily_stats', siteA);
    const res = await post(
      siteA,
      {
        events: [
          ev('st-session', { session_id: 'sess-old' }),
          ev('st-visitor', { visitor_id: 'vis-1' }),
          ev('st-user-linked', { user_id: 'u-linked', name: 'subscription_started' }),
          ev('st-user-new', { user_id: 'u-new', account_id: 'acct-9' }),
          ev('st-anon'),
          ev('st-unknown-session', { visitor_id: 'vis-later', session_id: 'sess-not-yet' }),
          ev('st-occurred', {
            visitor_id: 'vis-1',
            occurred_at: new Date(Date.now() - 86400_000).toISOString(),
          }),
        ],
      },
      { token: writeTokenA },
    );
    expect(res.statusCode).toBe(200);
    expect(res.body.created).toBe(7);
    const byKey = Object.fromEntries(res.body.results.map((r: any) => [r.idempotency_key, r]));

    expect(byKey['st-session']).toMatchObject({
      attribution: 'session',
      visitor_id: 'vis-1',
      session_id: 'sess-old',
    });
    // No session_id: borrow the visitor's latest tracker session.
    expect(byKey['st-visitor']).toMatchObject({
      attribution: 'visitor',
      visitor_id: 'vis-1',
      session_id: 'sess-new',
    });
    expect(byKey['st-user-linked']).toMatchObject({
      attribution: 'product_user',
      visitor_id: 'vis-linked',
      session_id: 'sess-linked',
      product_user_linked: true,
    });
    expect(byKey['st-user-new']).toMatchObject({
      attribution: 'synthetic',
      visitor_id: 'srv:u:u-new',
      session_id: 'srv:s:st-user-new',
      product_user_linked: true,
    });
    expect(byKey['st-anon']).toMatchObject({
      attribution: 'synthetic',
      visitor_id: 'srv:k:st-anon',
      product_user_linked: false,
    });
    expect(byKey['st-unknown-session']).toMatchObject({
      attribution: 'visitor',
      visitor_id: 'vis-later',
      session_id: 'sess-not-yet',
    });

    // Identity graph: the new user + account exist and are linked on the event;
    // a synthetic visitor is never recorded as a product-user visitor.
    const [newUserEvent] = await sql`
      SELECT e.product_user_id, e.product_account_id, pu.external_id
      FROM events e JOIN product_users pu ON pu.id = e.product_user_id
      WHERE e.id = ${byKey['st-user-new'].event_id}
    `;
    expect(newUserEvent.external_id).toBe('u-new');
    expect(newUserEvent.product_account_id).not.toBeNull();
    const synthLinks = await sql`
      SELECT 1 FROM product_user_visitors WHERE site_id = ${siteA} AND visitor_id LIKE 'srv:%'
    `;
    expect(synthLinks.length).toBe(0);

    const [occurred] =
      await sql`SELECT timestamp FROM events WHERE id = ${byKey['st-occurred'].event_id}`;
    expect(Date.now() - new Date(occurred.timestamp).getTime()).toBeGreaterThan(23 * 3600_000);

    expect(await count('sessions', siteA)).toBe(sessionsBefore);
    expect(await count('daily_stats', siteA)).toBe(statsBefore);
    const [{ pc }] = await sql`SELECT page_count AS pc FROM sessions WHERE id = 'sess-new'`;
    expect(pc).toBe(1);
  });

  test('rejects a session_id that belongs to another site or visitor', async () => {
    const otherSite = await post(
      siteA,
      { events: [ev('sc-1', { session_id: 'sess-b' })] },
      { token: writeTokenA },
    );
    expect(otherSite.statusCode).toBe(409);
    expect(otherSite.body.error.code).toBe('session_conflict');
    const otherVisitor = await post(
      siteA,
      { events: [ev('sc-2', { session_id: 'sess-old', visitor_id: 'vis-linked' })] },
      { token: writeTokenA },
    );
    expect(otherVisitor.statusCode).toBe(409);
  });

  test('applies a per-key rate limit with Retry-After', async () => {
    process.env.SERVER_EVENTS_RATE_LIMIT_PER_MIN = '2';
    try {
      const { __resetRateLimiterForTests } = await import('@/lib/rate-limit');
      __resetRateLimiterForTests();
      const statuses: number[] = [];
      let last: any;
      for (let i = 0; i < 3; i += 1) {
        last = await post(siteA, { events: [ev(`rl-${i}`)] }, { token: writeTokenA });
        statuses.push(last.statusCode);
      }
      expect(statuses).toEqual([200, 200, 429]);
      expect(last.body.error.code).toBe('rate_limit_exceeded');
      expect(Number(last.headers['retry-after'])).toBeGreaterThan(0);
      // Another key has its own budget.
      const other = await post(siteA2, { events: [ev('rl-other')] }, { token: siteA2KeyA });
      expect(other.statusCode).toBe(200);
    } finally {
      process.env.SERVER_EVENTS_RATE_LIMIT_PER_MIN = '1000';
    }
  });
});
