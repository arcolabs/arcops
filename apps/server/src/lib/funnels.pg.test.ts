import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';
import { seedUnrelatedOwner } from '@/tests/unrelated-owner';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

// Type-only annotations (`typeof import(...)`) so importing this file never
// eagerly evaluates `@/lib/funnels` → `@/lib/db` → `@/db/client` (which throws
// at module load when DATABASE_URL is unset). The runtime import happens in
// `beforeAll` after `process.env.DATABASE_URL` is pointed at the disposable
// database — the same pattern used by truth-semantics.pg.test.ts. When run
// directly, BOTH `ARCOPS_TEST_PG_URL` and `DATABASE_URL` must target the same
// disposable database (the `test:tenant:disposable` harness sets both); setting
// only the test URL leaves service calls writing into whatever `DATABASE_URL`
// names (2026-09-01 incident).
describePg('computeFunnel row-cap surfaces truncation (PostgreSQL)', () => {
  const suffix = `${Date.now()}`;
  const orgId = `org_fun_${suffix}`;
  const domain = `fun-${suffix}.example.test`;
  let sql: postgres.Sql;
  let dbClient: postgres.Sql | undefined;
  let siteId = 0;
  let computeFunnel: typeof import('@/lib/funnels').computeFunnel;

  // 2-step pageview funnel. Every visitor views "/" then "/pricing" (2 matched
  // rows each), ordered by visitor_id so the cap divides on a deterministic
  // visitor boundary — no off-by-one ambiguity in the expected step counts.
  const steps = [
    { type: 'pageview' as const, value: '/', label: 'Landing' },
    { type: 'pageview' as const, value: '/pricing', label: 'Pricing' },
  ];
  const range = { fromDt: '2026-01-01T00:00:00Z', toDt: '2026-02-01T00:00:00Z' };

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    sql = postgres(PG_URL!, { max: 3, prepare: false });
    await migrate(drizzle(sql), { migrationsFolder: 'src/db/migrations' });

    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${orgId}, 'Funnel Truncation Org', ${`fun-${suffix}`}, now())
    `;

    await seedUnrelatedOwner(sql, orgId);
    const [site] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, domain, name)
      VALUES (${orgId}, ${domain}, 'Funnel Truncation Site')
      RETURNING id
    `;
    siteId = site.id;

    // 4 visitors (v01..v04), 2 rows each = 8 matched rows. ORDER BY visitor_id
    // keeps a lexicographic prefix under the cap.
    for (const vid of ['v01', 'v02', 'v03', 'v04']) {
      const sid = `sess_${suffix}_${vid}`;
      await sql`
        INSERT INTO sessions (id, site_id, visitor_id, started_at, last_activity)
        VALUES (${sid}, ${siteId}, ${vid}, now(), now())
      `;
      await sql`
        INSERT INTO page_views (site_id, session_id, visitor_id, pathname, timestamp)
        VALUES
          (${siteId}, ${sid}, ${vid}, '/', ${'2026-01-10T00:00:00Z'}),
          (${siteId}, ${sid}, ${vid}, '/pricing', ${'2026-01-10T00:01:00Z'})
      `;
    }

    const funnelsModule = await import('@/lib/funnels');
    computeFunnel = funnelsModule.computeFunnel;
    // Capture the production `db` singleton's underlying pool so afterAll can
    // close it (a lingering pool can wedge bun:test on postgres.js thenables).
    const db = (await import('@/db/client')).db;
    dbClient = (db as any).$client;
  }, 120_000);

  afterAll(async () => {
    await dbClient?.end({ timeout: 5 }).catch(() => {});
    await sql?.end({ timeout: 5 }).catch(() => {});
  });

  test('returns truncated:false and complete counts when rows fit under the cap', async () => {
    const { results, truncated } = await computeFunnel(siteId, steps, range, 100);
    expect(truncated).toBe(false);
    expect(results[0].visitors).toBe(4);
    expect(results[1].visitors).toBe(4);
    expect(results[1].conv_from_first).toBe(1);
  });

  test('returns truncated:true and capped counts when rows meet the cap', async () => {
    // cap=5 keeps 5 rows: v01 (both), v02 (both), v03 ('/' only). step-0 counts
    // v01,v02,v03 = 3; step-1 counts v01,v02 = 2.
    const { results, truncated } = await computeFunnel(siteId, steps, range, 5);
    expect(truncated).toBe(true);
    expect(results[0].visitors).toBe(3);
    expect(results[1].visitors).toBe(2);
  });

  test('reports truncated:true exactly at the cap boundary (conservative >=)', async () => {
    // cap=8 equals the full row count: all rows kept, but rows.length >= cap
    // still signals truncation because LIMIT can't separate "exactly cap" from
    // "cap + a dropped tail" (mirrors flow's `rows.length >= FLOW_ROW_CAP`).
    const { results, truncated } = await computeFunnel(siteId, steps, range, 8);
    expect(truncated).toBe(true);
    expect(results[0].visitors).toBe(4);
    expect(results[1].visitors).toBe(4);
  });

  test('returns truncated:false for an empty match set (no rows, no false signal)', async () => {
    const emptySteps = [
      { type: 'pageview' as const, value: '/no-such-page', label: 'None' },
      { type: 'pageview' as const, value: '/also-none', label: 'None2' },
    ];
    const { results, truncated } = await computeFunnel(siteId, emptySteps, range, 5);
    expect(truncated).toBe(false);
    expect(results[0].visitors).toBe(0);
    expect(results[1].visitors).toBe(0);
  });
});
