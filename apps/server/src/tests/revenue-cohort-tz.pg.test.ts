import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';

import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

// Guards the topup-cohort block in
// `src/routes/api/sites/$id/analytics/revenue.ts`. The cohort/activity month
// labels must be pinned to UTC (`to_char(... AT TIME ZONE 'UTC', 'YYYY-MM')`)
// because `captured_at` is `timestamptz` and the grey-out guard's
// `currentMonthKey` is built strictly in UTC in JS. A bare `to_char` formats in
// the Postgres session `TimeZone` GUC; under an east-of-UTC GUC during the
// month-end seam that mixes two calendars, `maxObservableOffset` goes to `-1`,
// and the guard nulls the whole cohort row — including M0.
//
// Source-contract describe runs without a DB (the CI `test` job executes it).
// The PostgreSQL describe proves the UTC-pinned path renders M0 under a
// non-UTC GUC and is a no-op under UTC; run it via the disposable harness:
//   bun scripts/run-with-disposable-postgres.ts -- bun test --timeout 15000 src/tests/revenue-cohort-tz.pg.test.ts

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

const LIVE_ROUTE = path.join(import.meta.dir, '../routes/api/sites/$id/analytics/revenue.ts');
const TEST_SCHEMA = 'revenue_cohort_tz_test';
const SITE_ID = 4242;
const TABLE = `"${TEST_SCHEMA}"."stripe_charges"`;

// Verbatim replicas of the live route's calendar helpers (revenue.ts:304-338).
function diffMonths(earlier: string, later: string): number {
  const [ey, em] = earlier.split('-').map(Number);
  const [ly, lm] = later.split('-').map(Number);
  return (ly - ey) * 12 + (lm - em);
}

function currentMonthKey(now: Date): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
}

function buildRetentionMatrix(
  cohortRows: Array<{ stripe_customer_id: string; cohort: string }>,
  activityRows: Array<{ stripe_customer_id: string; month: string }>,
  now: Date,
): Array<{ cohort: string; size: number; retention: Array<number | null> }> {
  const cohortOf = new Map<string, string>();
  const cohortSize = new Map<string, number>();
  for (const row of cohortRows) {
    cohortOf.set(row.stripe_customer_id, row.cohort);
    cohortSize.set(row.cohort, (cohortSize.get(row.cohort) || 0) + 1);
  }
  const matrixCounts = new Map<string, Map<number, number>>();
  for (const row of activityRows) {
    const cohort = cohortOf.get(row.stripe_customer_id);
    if (!cohort) continue;
    const offset = diffMonths(cohort, row.month);
    if (offset < 0 || offset > 11) continue;
    if (!matrixCounts.has(cohort)) matrixCounts.set(cohort, new Map());
    const m = matrixCounts.get(cohort)!;
    m.set(offset, (m.get(offset) || 0) + 1);
  }
  const allCohorts = Array.from(cohortSize.keys()).sort().slice(-12);
  const key = currentMonthKey(now);
  return allCohorts.map((cohort) => {
    const size = cohortSize.get(cohort) || 0;
    const row = matrixCounts.get(cohort);
    const maxObservableOffset = diffMonths(cohort, key);
    const retention: Array<number | null> = [];
    for (let i = 0; i < 12; i++) {
      if (i > maxObservableOffset) {
        retention.push(null);
        continue;
      }
      const count = row?.get(i) ?? 0;
      retention.push(size > 0 ? count / size : null);
    }
    return { cohort, size, retention };
  });
}

const WHERE = `WHERE site_id = ${SITE_ID} AND product_type = 'topup'
    AND status = 'succeeded'
    AND stripe_customer_id IS NOT NULL
    AND captured_at IS NOT NULL`;
const FIXED_COHORT = `SELECT stripe_customer_id, to_char(MIN(captured_at) AT TIME ZONE 'UTC', 'YYYY-MM') AS cohort
    FROM ${TABLE}
    ${WHERE}
    GROUP BY stripe_customer_id`;
const FIXED_ACTIVITY = `SELECT DISTINCT stripe_customer_id, to_char(captured_at AT TIME ZONE 'UTC', 'YYYY-MM') AS month
    FROM ${TABLE}
    ${WHERE}`;
// Session-GUC baseline used only to assert the fix is a no-op when the server
// GUC is already UTC (so the pin never alters output on a UTC deployment).
const BASELINE_COHORT = `SELECT stripe_customer_id, to_char(MIN(captured_at), 'YYYY-MM') AS cohort
    FROM ${TABLE}
    ${WHERE}
    GROUP BY stripe_customer_id`;
const BASELINE_ACTIVITY = `SELECT DISTINCT stripe_customer_id, to_char(captured_at, 'YYYY-MM') AS month
    FROM ${TABLE}
    ${WHERE}`;

type BlockRows = {
  cohortRows: Array<{ stripe_customer_id: string; cohort: string }>;
  activityRows: Array<{ stripe_customer_id: string; month: string }>;
};

// Always-on source contract: guards the live route from regressing to the bare
// session-tz `to_char`. Runs without a DB, so the CI `test` job executes it.
describe('revenue cohort route pins cohort labels to UTC (source contract)', () => {
  const src = readFileSync(LIVE_ROUTE, 'utf8').replace(/\s+/g, ' ');

  test('cohort and activity month are formatted AT TIME ZONE UTC', () => {
    expect(src).toContain("to_char(MIN(captured_at) AT TIME ZONE 'UTC', 'YYYY-MM')");
    expect(src).toContain("to_char(captured_at AT TIME ZONE 'UTC', 'YYYY-MM')");
  });

  test('the bare session-tz to_char forms are gone', () => {
    expect(src).not.toContain("to_char(MIN(captured_at), 'YYYY-MM')");
    expect(src).not.toContain("to_char(captured_at, 'YYYY-MM')");
  });
});

describePg('revenue cohort matrix timezone seam (PostgreSQL)', () => {
  let sql: postgres.Sql;
  let fixedBerlin: BlockRows;
  let fixedUtc: BlockRows;
  let baselineUtc: BlockRows;

  beforeAll(async () => {
    sql = postgres(PG_URL!, { max: 2, prepare: false });
    await sql.unsafe(`CREATE SCHEMA IF NOT EXISTS "${TEST_SCHEMA}"`);
    await sql.unsafe(`CREATE TABLE IF NOT EXISTS ${TABLE} (
      id serial PRIMARY KEY,
      site_id integer NOT NULL,
      stripe_customer_id text,
      product_type text,
      status text,
      amount_cents integer NOT NULL DEFAULT 100,
      captured_at timestamptz
    )`);
    await sql.unsafe(`TRUNCATE TABLE ${TABLE} RESTART IDENTITY`);

    // cus_multi: first topup in the month-end UTC<->session-tz seam.
    // 2026-09-30 23:00 UTC == 2026-10-01 01:00 Europe/Berlin (UTC+2 DST).
    await sql.unsafe(`INSERT INTO ${TABLE}
      (site_id, stripe_customer_id, product_type, status, amount_cents, captured_at)
    VALUES
      (${SITE_ID}, 'cus_multi', 'topup', 'succeeded', 100, '2026-09-30 23:00:00+00')`);
    // Rows the cohort block's WHERE must exclude: non-topup, failed topup, a
    // different site_id, and a NULL customer.
    await sql.unsafe(`INSERT INTO ${TABLE}
      (site_id, stripe_customer_id, product_type, status, amount_cents, captured_at)
    VALUES
      (${SITE_ID}, 'cus_filter', 'subscription_new', 'succeeded', 100, '2026-09-15 12:00:00+00'),
      (${SITE_ID}, 'cus_filter', 'topup', 'failed', 100, '2026-09-15 12:00:00+00'),
      (999, 'cus_other_site', 'topup', 'succeeded', 100, '2026-09-30 23:00:00+00'),
      (${SITE_ID}, NULL, 'topup', 'succeeded', 100, '2026-09-15 12:00:00+00')`);

    const runBlock = async (
      guc: string,
      cohortSql: string,
      activitySql: string,
    ): Promise<BlockRows> =>
      sql.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL TIME ZONE '${guc}'`);
        const cohortRows = (await tx.unsafe(cohortSql)).map((r: any) => ({
          stripe_customer_id: r.stripe_customer_id as string,
          cohort: r.cohort as string,
        }));
        const activityRows = (await tx.unsafe(activitySql)).map((r: any) => ({
          stripe_customer_id: r.stripe_customer_id as string,
          month: r.month as string,
        }));
        return { cohortRows, activityRows };
      });

    fixedBerlin = await runBlock('Europe/Berlin', FIXED_COHORT, FIXED_ACTIVITY);
    fixedUtc = await runBlock('UTC', FIXED_COHORT, FIXED_ACTIVITY);
    baselineUtc = await runBlock('UTC', BASELINE_COHORT, BASELINE_ACTIVITY);
  }, 30_000);

  afterAll(async () => {
    if (sql) {
      try {
        await sql.unsafe(`DROP SCHEMA IF EXISTS "${TEST_SCHEMA}" CASCADE`);
      } catch {
        // best-effort teardown; the database is disposable
      }
      const closing = sql.end();
      await Promise.race([closing, new Promise((r) => setTimeout(r, 5_000))]);
    }
  }, 10_000);

  test('cohort block filters by site_id, product_type=topup, status=succeeded, non-null customer/captured_at', () => {
    expect(fixedBerlin.cohortRows.map((r) => r.stripe_customer_id).sort()).toEqual(['cus_multi']);
    expect(fixedBerlin.activityRows.map((r) => r.month).sort()).toEqual(['2026-09']);
  });

  test('Berlin (east-of-UTC) seam: the UTC-pinned cohort renders M0 (not greyed out)', () => {
    // Under Europe/Berlin the seam topup's session month is Oct, but the pinned
    // label is Sep (UTC). With currentMonthKey='2026-09', M0 must render.
    expect(fixedBerlin.cohortRows[0].cohort).toBe('2026-09');
    const seam = new Date('2026-09-30T23:30:00Z'); // UTC still Sep; Berlin already Oct
    const matrix = buildRetentionMatrix(fixedBerlin.cohortRows, fixedBerlin.activityRows, seam);
    const row = matrix.find((r) => r.cohort === '2026-09')!;
    expect(row).toBeDefined();
    expect(row.retention[0]).toBe(1); // M0 renders
    expect(row.retention.every((v) => v === null)).toBe(false); // not wholly greyed
  });

  test('UTC GUC: the pin is a no-op (output identical to the bare session-tz to_char)', () => {
    // Guarantees the fix never alters output on a UTC-DB deployment.
    expect(fixedUtc.cohortRows).toEqual(baselineUtc.cohortRows);
    expect(fixedUtc.activityRows).toEqual(baselineUtc.activityRows);
    expect(fixedUtc.cohortRows[0].cohort).toBe('2026-09');
  });
});
