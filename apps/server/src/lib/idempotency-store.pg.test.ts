// PostgreSQL coverage for the Drizzle IdempotencyStore's `commit` guard.
//
// The unit suite (idempotency.test.ts) exercises the reserve/replay state
// machine against an in-memory FakeStore that MIRRORS the guarded `commit`
// shape. This file verifies the actual SQL WHERE clause (`status =
// 'in_progress'`) against a real Postgres - that WHERE is the one place the
// "first commit wins, then stable" semantics are enforced. The bug was an
// unconditional `UPDATE ... WHERE id = $1` that let a late owner clobber an
// already-committed `done` row after a stale re-own.
//
// Run locally (disposable Postgres, requires docker):
//   bun scripts/run-with-disposable-postgres.ts -- bun test src/lib/idempotency-store.pg.test.ts
// CI runs it under the tenant-isolation job's env (ARCOPS_TEST_PG_URL +
// DATABASE_URL both pointing at a disposable database named `ci` or
// `arcops_test_*`). The suite skips cleanly when ARCOPS_TEST_PG_URL is unset so
// plain `bun test` stays green without a DB.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';
import { seedUnrelatedOwner } from '@/tests/unrelated-owner';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

// The store module imports `db` from @/lib/db, which reads DATABASE_URL at
// module load (src/db/client.ts throws `DATABASE_URL missing` otherwise). We
// set DATABASE_URL in beforeAll (to the disposable URL) BEFORE dynamically
// importing the store, so the global `db` points at the disposable Postgres.
// The dynamic import keeps this file import-safe when no DB env is set (the
// plain `bun test` suite stays green without a DB).
type DrizzleStore = typeof import('@/lib/idempotency-store');

describePg('drizzleIdempotencyStore.commit guard (PostgreSQL)', () => {
  let sql: ReturnType<typeof postgres>;
  let store: DrizzleStore['drizzleIdempotencyStore'];
  let siteId: number;
  const runKey = `pg-commit-${Date.now()}`;
  const fp = 'fp-pg';

  beforeAll(async () => {
    // The global db client is created at module load with DATABASE_URL; set it
    // before importing the store so the store's db pool targets the disposable.
    process.env.DATABASE_URL = PG_URL!;
    const mod = await import('@/lib/idempotency-store');
    store = mod.drizzleIdempotencyStore;

    sql = postgres(PG_URL!, { max: 2, prepare: false });
    await migrate(drizzle(sql), { migrationsFolder: 'src/db/migrations' });

    // Seed an org + site; idempotency_records.site_id FKs sites.id (cascade).
    const orgId = `org_idempotency_pg_${Date.now()}`;
    await sql`INSERT INTO organization (id, name, slug, created_at)
             VALUES (${orgId}, 'Idempotency PG', ${orgId}, now())`;

    await seedUnrelatedOwner(sql, orgId);
    const [site] = await sql<{ id: number }[]>`INSERT INTO sites (org_id, domain, name)
      VALUES (${orgId}, 'idempotency-pg.example.test', 'Idempotency PG')
      RETURNING id`;
    siteId = site.id;
  }, 60_000);

  afterAll(async () => {
    if (sql) await sql.end({ timeout: 5 });
  });

  test('commit on an in_progress row flips it to done (happy path)', async () => {
    const expiresAt = new Date(Date.now() + 60_000);
    const row = await store.tryInsert({
      siteId,
      key: `${runKey}-happy`,
      fingerprint: fp,
      expiresAt,
    });
    expect(row).not.toBeNull();
    await store.commit(row!.id, { status: 200, body: { ok: true, n: 1 } });
    const after = await store.find(siteId, `${runKey}-happy`);
    expect(after?.status).toBe('done');
    expect(after?.responseStatus).toBe(200);
    expect(after?.responseBody).toEqual({ ok: true, n: 1 });
  });

  test('a late commit on an already-done row is a no-op (first commit wins)', async () => {
    // The core replay-stability guarantee at the SQL level: after the first
    // commit flips the row to done, a second commit on the SAME id (a stale
    // prior owner whose handler outlived the TTL) must NOT overwrite it. The
    // `status = 'in_progress'` guard in the WHERE makes the UPDATE match zero
    // rows; the committed result is preserved.
    const expiresAt = new Date(Date.now() + 60_000);
    const row = await store.tryInsert({
      siteId,
      key: `${runKey}-noop`,
      fingerprint: fp,
      expiresAt,
    });
    await store.commit(row!.id, { status: 200, body: { winner: 1 } });
    await store.commit(row!.id, { status: 200, body: { winner: 2 } });
    const after = await store.find(siteId, `${runKey}-noop`);
    expect(after?.status).toBe('done');
    expect(after?.responseBody).toEqual({ winner: 1 });
    expect(after?.responseStatus).toBe(200);
  });

  test('re-own + late commit: first commit wins, then stable across replays', async () => {
    // Models the re-own-in-place reachability at the SQL level: a stale
    // in_progress row is reclaimed (re-owned in place, SAME id), then both
    // owners commit the same id. The first commit flips the row to done; the
    // late commit is rejected by the status guard (no-op). A duplicate read
    // replays the first-committed result (stable within the incident).
    const expiresAt = new Date(Date.now() + 60_000);
    const row = await store.tryInsert({
      siteId,
      key: `${runKey}-reown`,
      fingerprint: fp,
      expiresAt,
    });
    // Push created_at past IN_PROGRESS_TTL_SEC (300s) so reclaim wins.
    await sql`UPDATE idempotency_records SET created_at = now() - interval '360 seconds'
             WHERE id = ${row!.id}`;
    const won = await store.reclaim(row!.id, {
      fingerprint: fp,
      expiresAt,
      now: new Date(),
    });
    expect(won).not.toBeNull();
    expect(won!.id).toBe(row!.id); // re-own in place, same id

    await store.commit(row!.id, { status: 200, body: { winner: 'A' } });
    await store.commit(row!.id, { status: 202, body: { winner: 'B' } });

    const after = await store.find(siteId, `${runKey}-reown`);
    expect(after?.status).toBe('done');
    expect(after?.responseBody).toEqual({ winner: 'A' });
    expect(after?.responseStatus).toBe(200);
  });
});
