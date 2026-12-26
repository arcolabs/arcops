// Phase 3 of the audit unification, against real Postgres: the backfill's three
// safety properties, because it is the program's only one-way door.
//
//   1. A dry run writes nothing and reports what the apply would do.
//   2. The apply ports exactly the rows that have an org, tags each one, keeps
//      the row where it happened, and leaves the archive alone.
//   3. A second apply creates nothing: the idempotency key is derived from the
//      legacy row id, so a re-run cannot duplicate the archive.
//
// The refusal path for rows whose org has no `organization` row cannot be
// exercised here: `audit_logs.org_id` carries a FK to that table, so such a row
// cannot exist. It stays a unit-level guard on the summarizer.
//
// Skips cleanly when ARCOPS_TEST_PG_URL is unset, and is named in the
// tenant-isolation job, which refuses a skipped run.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;
const ORG_ID = 'org_audit_backfill';

describePg('audit backfill (real Postgres)', () => {
  let sql: postgres.Sql;
  let db: typeof import('@/db/client').db;
  let runAuditBackfill: typeof import('@/lib/audit-backfill-runner').runAuditBackfill;

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.ENCRYPTION_KEY ||= 'b'.repeat(64);
    sql = postgres(PG_URL!, { max: 2, connect_timeout: 15 });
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
    await sql.unsafe('ALTER TABLE "sites" ALTER COLUMN "org_id" SET NOT NULL');
    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${ORG_ID}, 'Audit Backfill', 'audit-backfill', now())
    `;

    // Three legacy rows: one with an org and an actor, one with an org and only
    // an API key, and one platform-level row that must stay in the archive.
    await sql`
      INSERT INTO audit_logs (user_id, user_email, api_key_id, action, target_type, target_id, org_id, site_id, created_at)
      VALUES
        (NULL, 'human@example.test', NULL, 'inbox.thread.close', 'inbox_thread', 'thr_1', ${ORG_ID}, NULL, '2026-05-01T09:00:00Z'),
        (NULL, NULL, 'key_1', 'api_key.create', 'api_key', 'key_1', ${ORG_ID}, NULL, '2026-05-02T09:00:00Z'),
        (NULL, 'admin@example.test', NULL, 'platform.login', NULL, NULL, NULL, NULL, '2026-05-03T09:00:00Z')
    `;

    const client = await import('@/db/client');
    db = client.db;
    await db.$client`SELECT 1`;
    runAuditBackfill = (await import('@/lib/audit-backfill-runner')).runAuditBackfill;
  });

  afterAll(async () => {
    await db?.$client?.end().catch(() => {});
    await sql.end();
  });

  test('a dry run reports the split and writes nothing', async () => {
    const report = await runAuditBackfill(db, { apply: false, log: () => {} });
    expect(report.summary.scanned).toBe(3);
    expect(report.summary.mapped).toBe(2);
    expect(report.summary.platformOnly).toBe(1);
    expect(report.summary.actorNamespaces).toEqual({ user: 1, api_key: 1 });
    expect(report.created).toBe(0);
    const [ledger] = await sql`SELECT count(*)::int AS n FROM audit_events`;
    expect(ledger.n).toBe(0);
  });

  test('the apply ports the org-scoped rows, tags them, and keeps their time', async () => {
    const report = await runAuditBackfill(db, { apply: true, log: () => {} });
    expect(report.created).toBe(2);
    expect(report.taggedRows).toBe(2);

    const rows = await sql`
      SELECT actor, action, subject_type, occurred_at, payload_json
      FROM audit_events ORDER BY id
    `;
    expect(rows).toHaveLength(2);
    expect(rows[0].actor).toBe('user:human@example.test');
    expect(rows[0].action).toBe('inbox.thread.close');
    expect(rows[0].subject_type).toBe('inbox_thread');
    // The row sorts where it happened, not where the backfill ran.
    expect(new Date(rows[0].occurred_at).toISOString()).toBe('2026-05-01T09:00:00.000Z');
    expect(rows[0].payload_json.legacyAuditLogId).toBeGreaterThan(0);
    expect(rows[1].actor).toBe('api_key:key_1');

    // The archive is untouched: it is still the record the CLI reads.
    const [archive] = await sql`SELECT count(*)::int AS n FROM audit_logs`;
    expect(archive.n).toBe(3);
    const [platform] = await sql`
      SELECT count(*)::int AS n FROM audit_events WHERE action = 'platform.login'
    `;
    expect(platform.n).toBe(0);
  });

  test('a second apply creates nothing', async () => {
    const report = await runAuditBackfill(db, { apply: true, log: () => {} });
    expect(report.created).toBe(0);
    expect(report.alreadyPresent).toBe(2);
    const [ledger] = await sql`SELECT count(*)::int AS n FROM audit_events`;
    expect(ledger.n).toBe(2);
  });

  test('refuses a target fingerprint that is not the live one', async () => {
    await expect(
      runAuditBackfill(db, {
        apply: false,
        expectedTarget: 'somewhere-else/arcops',
        log: () => {},
      }),
    ).rejects.toThrow(/Refusing to run/);
  });
});
