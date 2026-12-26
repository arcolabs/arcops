// V1 §10 slice S18 — real-Postgres acceptance for the durable ops-alert
// dedupe (ops-alerts.ts + migration 0100, ops_alert_deliveries).
//
// The unit suite (ops-alerts.test.ts) pins the in-memory fallback path; this
// suite pins the durable one: the atomic reservation (two calls in the window
// send once, concurrent calls send once), re-alerting after the window, and
// restart survival (the durable row dedupes even with the process-local map
// empty). It also pins the send-outcome semantics that were previously only
// map-backed: a thrown fetch does not consume the slot, a completed HTTP
// error does. It also pins the site FK's ON DELETE cascade: without it,
// deleting a site would fail with an FK violation as soon as a delivery row
// exists.
//
// Skip-guarded like the other pg suites: without ARCOPS_TEST_PG_URL the whole
// describe skips. Run ALONE through the shared runner:
//
//   /home/kai/.cache/arcops-probes/run-pg.sh "$PWD" src/lib/ops-alerts.pg.test.ts migrate

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

describePg('V1 §10 ops alert durable dedupe (S18) — real Postgres', () => {
  let sql: postgres.Sql;
  let alerts: typeof import('@/lib/ops-alerts');
  let siteId = 0;

  const originalFetch = globalThis.fetch;
  let fetchCount = 0;
  let fetchImpl: () => Response = () => new Response(JSON.stringify({ code: 0 }), { status: 200 });

  const key = (code: string, site: number | null) => `${code}|${site ?? ''}`;
  const row = async (dedupeKey: string) => {
    const rows = await sql<
      { send_count: number; last_status: string | null; site_id: number | null }[]
    >`SELECT send_count, last_status, site_id FROM ops_alert_deliveries WHERE dedupe_key = ${dedupeKey}`;
    return rows[0] ?? null;
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.ARCOPS_OPS_LARK_WEBHOOK_URL = 'https://open.feishu.cn/webhook/ops-alerts-pg-test';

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

    // Workspace with an owner (the tenant-isolation job's
    // owner-less-organization invariant), plus one Site for the FK path.
    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES ('ops_alert_org', 'Ops Alert Org', 'ops_alert_org', now())
    `;
    await sql`
      INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
      VALUES ('ops-alert-owner', 'Ops Alert Owner', 'ops-alert-owner@example.test', true, now(), now())
    `;
    await sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at)
      VALUES ('ops-alert-member', 'ops_alert_org', 'ops-alert-owner', 'owner', now())
    `;
    const [site] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, domain, name)
      VALUES ('ops_alert_org', 'ops-alert.test', 'Ops Alert') RETURNING id
    `;
    siteId = site.id;

    globalThis.fetch = (async (_url: any, _init?: any) => {
      fetchCount += 1;
      return fetchImpl();
    }) as typeof fetch;

    alerts = await import('@/lib/ops-alerts');
  }, 60_000);

  afterAll(async () => {
    globalThis.fetch = originalFetch;
    delete process.env.ARCOPS_OPS_LARK_WEBHOOK_URL;
    if (sql) await sql.end();
  });

  beforeEach(async () => {
    fetchCount = 0;
    fetchImpl = () => new Response(JSON.stringify({ code: 0 }), { status: 200 });
    await alerts.resetOpsAlertDedupeForTests();
  });

  test('two calls within the window send once and record the delivery', async () => {
    await alerts.sendOpsAlert({ code: 's18_window', siteId, title: 'a' });
    await alerts.sendOpsAlert({ code: 's18_window', siteId, title: 'a again' });
    expect(fetchCount).toBe(1);
    const stored = await row(key('s18_window', siteId));
    expect(stored).toMatchObject({ send_count: 1, last_status: 'ok', site_id: siteId });
  });

  test('sends again once the previous send is older than the window', async () => {
    await alerts.sendOpsAlert({ code: 's18_expired', siteId, title: 'first' });
    expect(fetchCount).toBe(1);
    await sql`
      UPDATE ops_alert_deliveries SET last_sent_at = now() - interval '7 hours'
      WHERE dedupe_key = ${key('s18_expired', siteId)}
    `;
    await alerts.sendOpsAlert({ code: 's18_expired', siteId, title: 'second' });
    expect(fetchCount).toBe(2);
    const stored = await row(key('s18_expired', siteId));
    expect(stored?.send_count).toBe(2);
  });

  test('a send just inside the window (5 h 59 m) is still deduped', async () => {
    // Pins the window LENGTH from below: the expiry test at 7 h passes even
    // if the constant were accidentally shorter (e.g. 5 h). 59 minutes of
    // slack dwarfs execution jitter, so no clock pinning is needed.
    await alerts.sendOpsAlert({ code: 's18_window_edge', siteId, title: 'first' });
    expect(fetchCount).toBe(1);
    await sql`
      UPDATE ops_alert_deliveries SET last_sent_at = now() - interval '5 hours 59 minutes'
      WHERE dedupe_key = ${key('s18_window_edge', siteId)}
    `;
    await alerts.sendOpsAlert({ code: 's18_window_edge', siteId, title: 'second' });
    expect(fetchCount).toBe(1);
  });

  test('a simulated restart (empty in-memory map) still dedupes via the durable row', async () => {
    await alerts.sendOpsAlert({ code: 's18_restart', siteId, title: 'before restart' });
    expect(fetchCount).toBe(1);
    // A deploy/restart empties only the process-local map; the durable row
    // must carry the dedupe on its own.
    alerts.resetOpsAlertMemoryForTests();
    await alerts.sendOpsAlert({ code: 's18_restart', siteId, title: 'after restart' });
    expect(fetchCount).toBe(1);
  });

  test('concurrent calls for the same key send exactly once', async () => {
    await Promise.all([
      alerts.sendOpsAlert({ code: 's18_race', siteId, title: 'one' }),
      alerts.sendOpsAlert({ code: 's18_race', siteId, title: 'two' }),
      alerts.sendOpsAlert({ code: 's18_race', siteId, title: 'three' }),
    ]);
    expect(fetchCount).toBe(1);
    const stored = await row(key('s18_race', siteId));
    expect(stored?.send_count).toBe(1);
  });

  test('a thrown fetch does not consume the slot: the next call retries', async () => {
    fetchImpl = () => {
      throw new Error('network down');
    };
    await alerts.sendOpsAlert({ code: 's18_transport', siteId, title: 'attempt' });
    expect(fetchCount).toBe(1);
    let stored = await row(key('s18_transport', siteId));
    expect(stored).toMatchObject({ send_count: 0, last_status: 'transport_error' });

    fetchImpl = () => new Response(JSON.stringify({ code: 0 }), { status: 200 });
    await alerts.sendOpsAlert({ code: 's18_transport', siteId, title: 'retry' });
    expect(fetchCount).toBe(2);
    stored = await row(key('s18_transport', siteId));
    expect(stored).toMatchObject({ send_count: 1, last_status: 'ok' });
  });

  test('a completed HTTP error does not consume the slot: the next call retries', async () => {
    fetchImpl = () => new Response('boom', { status: 500 });
    await alerts.sendOpsAlert({ code: 's18_http500', siteId, title: 'broken webhook' });
    let stored = await row(key('s18_http500', siteId));
    expect(stored).toMatchObject({ send_count: 0, last_status: 'http_500' });

    fetchImpl = () => new Response(JSON.stringify({ code: 0 }), { status: 200 });
    await alerts.sendOpsAlert({ code: 's18_http500', siteId, title: 'recovered' });
    await alerts.sendOpsAlert({ code: 's18_http500', siteId, title: 'deduped after ok' });
    expect(fetchCount).toBe(2);
    stored = await row(key('s18_http500', siteId));
    expect(stored).toMatchObject({ send_count: 1, last_status: 'ok' });
  });

  test('a null-site alert dedupes on its own key and never touches the FK', async () => {
    await alerts.sendOpsAlert({ code: 's18_nosite', title: 'platform wide' });
    await alerts.sendOpsAlert({ code: 's18_nosite', title: 'platform wide again' });
    expect(fetchCount).toBe(1);
    const stored = await row(key('s18_nosite', null));
    expect(stored).toMatchObject({ send_count: 1, site_id: null });
  });

  test('deleting a site cascades its delivery rows (ON DELETE cascade)', async () => {
    // The cascade is the only thing keeping site deletion working once a
    // delivery row exists: without it the DELETE below would violate the FK.
    const [doomed] = await sql<{ id: number }[]>`
      INSERT INTO sites (org_id, domain, name)
      VALUES ('ops_alert_org', 'ops-alert-doomed.test', 'Doomed') RETURNING id
    `;
    await alerts.sendOpsAlert({ code: 's18_cascade', siteId: doomed.id, title: 'before delete' });
    expect(fetchCount).toBe(1);
    expect(await row(key('s18_cascade', doomed.id))).not.toBeNull();

    await sql`DELETE FROM sites WHERE id = ${doomed.id}`;
    expect(await row(key('s18_cascade', doomed.id))).toBeNull();
  });

  // Keep last: drops and recreates the table, so a restore failure would only
  // hurt tests after it (there are none).
  test('a missing table (pre-migration deploy window) still alerts via the fallback', async () => {
    // Deploy ordering: the new code can briefly run before migration 0100 is
    // applied. The reservation must fail into the fallback and the alert must
    // not be lost.
    await sql`DROP TABLE ops_alert_deliveries`;
    try {
      await alerts.sendOpsAlert({ code: 's18_deploy_window', siteId, title: 'table missing' });
      expect(fetchCount).toBe(1);
      // The fallback's in-memory dedupe still applies while the store is down.
      await alerts.sendOpsAlert({ code: 's18_deploy_window', siteId, title: 'again' });
      expect(fetchCount).toBe(1);
    } finally {
      // Restore the table exactly as the migration that creates it defines it.
      const dir = path.join(import.meta.dir, '../db/migrations');
      const migration = readdirSync(dir)
        .filter((f) => f.endsWith('.sql'))
        .sort()
        .findLast((f) =>
          readFileSync(path.join(dir, f), 'utf8').includes('CREATE TABLE "ops_alert_deliveries"'),
        );
      if (!migration) throw new Error('ops_alert_deliveries migration not found');
      const text = readFileSync(path.join(dir, migration), 'utf8');
      for (const stmt of text.split('--> statement-breakpoint')) {
        const s = stmt.trim();
        if (s) await sql.unsafe(s);
      }
    }
    // The durable path works again immediately after the migration lands.
    await alerts.resetOpsAlertDedupeForTests();
    await alerts.sendOpsAlert({ code: 's18_deploy_window', siteId, title: 'table restored' });
    expect(fetchCount).toBe(2);
  });
});
