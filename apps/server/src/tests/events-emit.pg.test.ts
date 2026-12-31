// src/tests/events-emit.pg.test.ts
//
// Real-Postgres integration test for the events transactional-outbox primitive
// (lib/events/emit.ts + emit-core.ts). Proves the fix for the orphan-hole bug:
// on the pool-default path, the outbound_events row and its event_deliveries
// expansion commit atomically, so a failure between the two writes (e.g. an
// FK violation from a concurrently-deleted endpoint riding in the batch
// INSERT) leaves no durable orphan outbound_events row with zero deliveries.
// The runner only drains event_deliveries, so without atomicity such an orphan
// is unreachable by any automatic recovery path.
//
// Also covers the unchanged contract for caller-supplied transactions: they
// are used verbatim, so the event row + deliveries commit atomically with the
// caller's business write (and roll back with it).
//
// Requires ARCOPS_TEST_PG_URL (a throwaway Postgres). Absent -> skips so plain
// `bun test` stays green without a DB.
//
// Run locally (bounded): bun scripts/run-with-disposable-postgres.ts -- \
//   bun test --timeout 15000 src/tests/events-emit.pg.test.ts

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from './disposable-postgres';
import { seedUnrelatedOwner } from '@/tests/unrelated-owner';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

describePg('events emit — real Postgres', () => {
  let sql: postgres.Sql;
  let appClient: postgres.Sql | undefined;
  let emitEvent: typeof import('@/lib/events/emit').emitEvent;
  let emitSiteEvent: typeof import('@/lib/events/emit').emitSiteEvent;
  let emitEventWithDb: typeof import('@/lib/events/emit-core').emitEventWithDb;
  let systemDb: typeof import('@/lib/db/tenant').systemDb;

  // Happy-path org with three active matching endpoints (A, B, C).
  const ORG = 'org-events-emit';
  let siteId: number;
  let epA: number;
  let epB: number;
  let epC: number;

  // Failure org whose matched set includes the poisoned endpoint P. A
  // BEFORE INSERT row trigger on event_deliveries raises for any delivery to
  // P, deterministically failing the batch INSERT (Postgres aborts the whole
  // multi-row statement on one row's error) the way a concurrently-deleted
  // endpoint's FK violation would.
  const ORG_FAIL = 'org-events-fail';
  let siteIdFail: number;
  let poisonId: number;

  // Org with no endpoints at all (genuinely-zero-subscribers case).
  const ORG_EMPTY = 'org-events-empty';

  // Org with one active and one disabled endpoint (subscription filter).
  const ORG_DISABLED = 'org-events-disabled';
  let epActive: number;
  let epDisabled: number;

  beforeAll(async () => {
    // App modules read env at import time: point the pool at the test DB and
    // configure the AES keyring before importing anything that touches them.
    process.env.DATABASE_URL = PG_URL!;
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);

    sql = postgres(PG_URL!, { max: 2 });
    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const dir = path.join(import.meta.dir, '../db/migrations');
    const files = readdirSync(dir)
      .filter((file) => file.endsWith('.sql'))
      .sort();
    for (const file of files) {
      const migration = readFileSync(path.join(dir, file), 'utf8');
      for (const statement of migration.split('--> statement-breakpoint')) {
        if (statement.trim()) await sql.unsafe(statement.trim());
      }
    }

    const { resetCryptoForTests } = await import('@/lib/crypto');
    resetCryptoForTests();

    await sql`INSERT INTO organization (id, name, slug, created_at)
             VALUES (${ORG}, 'Events Emit', 'events-emit', now()),
                    (${ORG_FAIL}, 'Events Fail', 'events-fail', now()),
                    (${ORG_EMPTY}, 'Events Empty', 'events-empty', now()),
                    (${ORG_DISABLED}, 'Events Disabled', 'events-disabled', now()),
                    ('org-events-storm', 'Events Storm', 'events-storm', now())`;
    for (const ownedOrgId of [ORG, ORG_FAIL, ORG_EMPTY, ORG_DISABLED, 'org-events-storm']) {
      await seedUnrelatedOwner(sql, ownedOrgId);
    }
    const [user] =
      await sql`INSERT INTO users (email) VALUES ('events-emit@test.dev') RETURNING id`;

    const [site] = await sql`INSERT INTO sites (domain, name, org_id, user_id)
             VALUES ('events-emit.dev', 'Events Emit', ${ORG}, ${user.id})
             RETURNING id`;
    siteId = site.id;
    const [siteFail] = await sql`INSERT INTO sites (domain, name, org_id, user_id)
             VALUES ('events-fail.dev', 'Events Fail', ${ORG_FAIL}, ${user.id})
             RETURNING id`;
    siteIdFail = siteFail.id;

    // emitEventWithDb only reads (id, enabled_events, site_filter, status) from
    // notification_endpoints; encrypted_config is never decrypted on the emit
    // path, so a placeholder ciphertext is sufficient. enabled_events uses the
    // 'inbox.*' family wildcard so any inbox.* event matches all three.
    const insertEndpoint = async (
      uid: string,
      org: string,
      name: string,
      events: string[],
      status: string,
    ) => {
      const [row] = await sql`
        INSERT INTO notification_endpoints
          (endpoint_uid, org_id, transport, name, encrypted_config, enabled_events, status)
        VALUES
          (${uid}, ${org}, 'webhook', ${name}, 'ct', ${JSON.stringify(events)}::jsonb, ${status})
        RETURNING id
      `;
      return row.id as number;
    };
    epA = await insertEndpoint('we_epA', ORG, 'Endpoint A', ['inbox.*'], 'active');
    epB = await insertEndpoint('we_epB', ORG, 'Endpoint B', ['inbox.*'], 'active');
    epC = await insertEndpoint('we_epC', ORG, 'Endpoint C', ['inbox.*'], 'active');

    const a2 = await insertEndpoint('we_epA2', ORG_FAIL, 'Endpoint A2', ['inbox.*'], 'active');
    const b2 = await insertEndpoint('we_epB2', ORG_FAIL, 'Endpoint B2', ['inbox.*'], 'active');
    void a2;
    void b2;
    poisonId = await insertEndpoint('we_poison', ORG_FAIL, 'Poison', ['inbox.*'], 'active');

    epActive = await insertEndpoint('we_active', ORG_DISABLED, 'Active', ['inbox.*'], 'active');
    epDisabled = await insertEndpoint(
      'we_disabled',
      ORG_DISABLED,
      'Disabled',
      ['inbox.*'],
      'disabled',
    );

    // Deterministic batch-INSERT failure: raise for any delivery whose
    // endpoint is the poisoned one. This simulates one row in the batch
    // failing (the way a concurrently-deleted endpoint's FK violation would
    // abort the entire multi-row INSERT statement).
    await sql.unsafe(`
      CREATE OR REPLACE FUNCTION events_test_poison_delivery() RETURNS trigger
      LANGUAGE plpgsql AS $$
      DECLARE uid text;
      BEGIN
        SELECT endpoint_uid INTO uid FROM notification_endpoints WHERE id = NEW.endpoint_id;
        IF uid = 'we_poison' THEN
          RAISE EXCEPTION 'events-test: poisoned endpoint';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER events_test_poison_delivery_trigger
        BEFORE INSERT ON event_deliveries
        FOR EACH ROW EXECUTE FUNCTION events_test_poison_delivery();
    `);

    const emitModule = await import('@/lib/events/emit');
    emitEvent = emitModule.emitEvent;
    emitSiteEvent = emitModule.emitSiteEvent;
    const coreModule = await import('@/lib/events/emit-core');
    emitEventWithDb = coreModule.emitEventWithDb;
    const tenantModule = await import('@/lib/db/tenant');
    systemDb = tenantModule.systemDb;
    const client = await import('@/db/client');
    appClient = (client.db as any).$client;
  }, 30_000);

  afterAll(async () => {
    // Deterministic, timeout-safe teardown (Bun + postgres.js wedge habit):
    // both pools close concurrently and the hook settles within a hard cap.
    const closing = Promise.allSettled([appClient?.end({ timeout: 2 }), sql?.end({ timeout: 2 })]);
    await Promise.race([closing, new Promise((resolve) => setTimeout(resolve, 5_000))]);
  }, 10_000);

  async function eventCount(org: string, type?: string) {
    const [{ count }] = type
      ? await sql`SELECT count(*)::int AS count FROM outbound_events WHERE org_id = ${org} AND event_type = ${type}`
      : await sql`SELECT count(*)::int AS count FROM outbound_events WHERE org_id = ${org}`;
    return count as number;
  }

  async function deliveryCount(org: string, type?: string) {
    const [{ count }] = type
      ? await sql`SELECT count(*)::int AS count FROM event_deliveries ed
                  JOIN outbound_events oe ON oe.id = ed.event_id
                  WHERE oe.org_id = ${org} AND oe.event_type = ${type}`
      : await sql`SELECT count(*)::int AS count FROM event_deliveries ed
                  JOIN outbound_events oe ON oe.id = ed.event_id
                  WHERE oe.org_id = ${org}`;
    return count as number;
  }

  // Capture a rejection without `.rejects` (Bun can wedge on a postgres.js
  // query thenable; emitEvent itself is a normal async function, so this is
  // belt-and-suspenders and keeps the runner bounded).
  async function reject<T>(promise: Promise<T>): Promise<unknown> {
    try {
      await promise;
      return undefined;
    } catch (error) {
      return error;
    }
  }

  test('pool-default happy path: event row + deliveries commit atomically', async () => {
    const result = await emitEvent({
      orgId: ORG,
      siteId,
      type: 'inbox.message.received',
      data: { ok: true },
    });
    expect(result).not.toBeNull();
    expect(result!.deliveryCount).toBe(3);
    expect(result!.eventUid).toMatch(/^evt_/);

    expect(await eventCount(ORG, 'inbox.message.received')).toBe(1);
    expect(await deliveryCount(ORG, 'inbox.message.received')).toBe(3);

    const rows = await sql`
      SELECT ed.endpoint_id FROM event_deliveries ed
      JOIN outbound_events oe ON oe.id = ed.event_id
      WHERE oe.org_id = ${ORG} AND oe.event_type = 'inbox.message.received'
    `;
    expect(rows.map((r) => r.endpoint_id).sort((a, b) => a - b)).toEqual(
      [epA, epB, epC].sort((a, b) => a - b),
    );
  });

  test('pool-default batch-INSERT failure rolls the event row back (no orphan)', async () => {
    // The matched set for ORG_FAIL is [A2, B2, P]; the poison trigger raises on
    // P, aborting the whole batch INSERT. With the fix the event row rolls
    // back with the failed batch — no durable orphan outbound_events row.
    const before = await eventCount(ORG_FAIL);
    const err = await reject(
      emitEvent({
        orgId: ORG_FAIL,
        siteId: siteIdFail,
        type: 'inbox.fail.batch',
        data: { poisoned: true },
      }),
    );
    // The emit must throw (the batch INSERT into event_deliveries fails). The
    // poison trigger's RAISE message is not always in the wrapped error's
    // top-level string, so match the failing statement itself; the no-orphan
    // assertions below are the actual fix proof.
    expect(err).toBeDefined();
    expect(String(err)).toMatch(/event_deliveries/i);

    expect(await eventCount(ORG_FAIL, 'inbox.fail.batch')).toBe(0);
    expect(await deliveryCount(ORG_FAIL, 'inbox.fail.batch')).toBe(0);
    expect(await eventCount(ORG_FAIL)).toBe(before);
  });

  test('emitSiteEvent pool-default batch-INSERT failure leaves no orphan', async () => {
    const before = await eventCount(ORG_FAIL);
    const err = await reject(emitSiteEvent(siteIdFail, 'inbox.fail.site', { poisoned: true }));
    expect(err).toBeDefined();
    expect(String(err)).toMatch(/event_deliveries/i);

    expect(await eventCount(ORG_FAIL, 'inbox.fail.site')).toBe(0);
    expect(await deliveryCount(ORG_FAIL, 'inbox.fail.site')).toBe(0);
    expect(await eventCount(ORG_FAIL)).toBe(before);
  });

  test('caller-supplied transaction is used verbatim: rollback unwinds the event row', async () => {
    // A caller that owns a business transaction passes it to emitEvent; the
    // event row + deliveries must commit or roll back with that transaction.
    // If emitEvent double-wrapped, the inner tx would commit independently of
    // this outer rollback and leave an orphan — this guards against that.
    const err = await reject(
      systemDb.transaction(async (tx) => {
        await emitEvent(
          { orgId: ORG, siteId, type: 'inbox.tx.rollback', data: { phase: 'rollback' } },
          tx,
        );
        throw new Error('business-rollback');
      }),
    );
    expect(err).toBeDefined();
    expect(String(err)).toMatch(/business-rollback/);

    expect(await eventCount(ORG, 'inbox.tx.rollback')).toBe(0);
    expect(await deliveryCount(ORG, 'inbox.tx.rollback')).toBe(0);
  });

  test('caller-supplied transaction commits the event row with the business write', async () => {
    await systemDb.transaction(async (tx) => {
      await emitEvent(
        { orgId: ORG, siteId, type: 'inbox.tx.commit', data: { phase: 'commit' } },
        tx,
      );
    });

    expect(await eventCount(ORG, 'inbox.tx.commit')).toBe(1);
    expect(await deliveryCount(ORG, 'inbox.tx.commit')).toBe(3);
  });

  test('direct emitEventWithDb on a caller tx rolls back with it (tx path unchanged)', async () => {
    // The growth-signals / platform-billing / organic-work / proposals callers
    // call emitEventWithDb directly with their own tx; the fix must not change
    // that path.
    const err = await reject(
      systemDb.transaction(async (tx) => {
        await emitEventWithDb(
          { orgId: ORG, siteId, type: 'inbox.direct.rollback', data: { phase: 'direct' } },
          tx,
        );
        throw new Error('direct-rollback');
      }),
    );
    expect(err).toBeDefined();
    expect(String(err)).toMatch(/direct-rollback/);

    expect(await eventCount(ORG, 'inbox.direct.rollback')).toBe(0);
    expect(await deliveryCount(ORG, 'inbox.direct.rollback')).toBe(0);
  });

  test('no matching endpoints: event row commits with zero deliveries (not an orphan)', async () => {
    // A genuine zero-subscriber emit is NOT the bug — the event row is
    // intentionally persisted for audit. The fix must not prevent that.
    const result = await emitEvent({
      orgId: ORG_EMPTY,
      siteId: null,
      type: 'inbox.nomatch',
      data: { empty: true },
    });
    expect(result).not.toBeNull();
    expect(result!.deliveryCount).toBe(0);

    expect(await eventCount(ORG_EMPTY, 'inbox.nomatch')).toBe(1);
    expect(await deliveryCount(ORG_EMPTY, 'inbox.nomatch')).toBe(0);
  });

  test('storm guard still drops above the per-(org,type) cap under the tx wrap', async () => {
    // The storm guard runs inside emitEventWithDb before any DB write, so the
    // pool-default tx wrap must not bypass it: the (EMIT_LIMIT_PER_MINUTE + 1)th
    // emit for the same (org, type) returns null and writes nothing. Use a
    // dedicated org + type and no endpoints so each allowed emit is a single
    // outbound_events insert.
    const STORM_ORG = 'org-events-storm';
    const TYPE = 'inbox.storm';
    const CAP = 120; // EMIT_LIMIT_PER_MINUTE in emit-core.ts
    let drops = 0;
    for (let i = 0; i < CAP + 1; i += 1) {
      const result = await emitEvent({ orgId: STORM_ORG, siteId: null, type: TYPE, data: { i } });
      if (result === null) drops += 1;
    }
    expect(drops).toBe(1);
    expect(await eventCount(STORM_ORG, TYPE)).toBe(CAP);
    expect(await deliveryCount(STORM_ORG, TYPE)).toBe(0);
  });

  test('disabled endpoints are excluded from the delivery expansion', async () => {
    const result = await emitEvent({
      orgId: ORG_DISABLED,
      siteId: null,
      type: 'inbox.disabled',
      data: { filtered: true },
    });
    expect(result).not.toBeNull();
    expect(result!.deliveryCount).toBe(1);

    expect(await eventCount(ORG_DISABLED, 'inbox.disabled')).toBe(1);
    expect(await deliveryCount(ORG_DISABLED, 'inbox.disabled')).toBe(1);
    const rows = await sql`
      SELECT ed.endpoint_id FROM event_deliveries ed
      JOIN outbound_events oe ON oe.id = ed.event_id
      WHERE oe.org_id = ${ORG_DISABLED} AND oe.event_type = 'inbox.disabled'
    `;
    expect(rows.map((r) => r.endpoint_id)).toEqual([epActive]);
    void epDisabled;
  });
  test('five schedulers elect one owner and fail over on disconnect', async () => {
    const { cronOwner } = await import('@/server/cron-owner');
    const owners = Array.from({ length: 5 }, () => cronOwner(PG_URL!));
    try {
      const poll = () => Promise.all(owners.map((o) => o.ownsSchedule()));
      const first = await poll();
      expect(first.filter(Boolean)).toHaveLength(1);
      expect(await poll()).toEqual(first);
      await owners.splice(first.indexOf(true), 1)[0].close();
      expect((await poll()).filter(Boolean)).toHaveLength(1);
    } finally {
      await Promise.all(owners.map((o) => o.close()));
    }
  });

  test('delivery claim excludes competitors, fences expired attempts and parks uncertain sends', async () => {
    const { claimDelivery, markDispatch, deliverDeliveryById } =
      await import('@/lib/events/runner');
    const { replayDelivery } = await import('@/lib/events/replay');
    const event = await emitEvent({ orgId: ORG, siteId, type: 'inbox.claim', data: {} });
    const [row] =
      await sql`SELECT d.id FROM event_deliveries d JOIN outbound_events e ON e.id=d.event_id
      WHERE d.endpoint_id=${epA} AND e.event_uid=${event!.eventUid}`;
    const id = Number(row.id);
    await sql`UPDATE event_deliveries SET status='failed', next_attempt_at=now() WHERE id=${id}`;
    const claims = await Promise.all(Array.from({ length: 5 }, () => claimDelivery(id)));
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await replayDelivery(id)).toBeNull();
    expect(await deliverDeliveryById(id)).toBe('skipped');
    await sql`UPDATE event_deliveries SET next_attempt_at=now() WHERE id=${id}`;
    const replacement = await claimDelivery(id);
    expect(replacement).toBeDefined();
    await expect(markDispatch(claims.find(Boolean)!)).rejects.toThrow('delivery_lease_lost');
    await markDispatch(replacement!);
    await sql`UPDATE event_deliveries SET next_attempt_at=now() WHERE id=${id}`;
    expect(await deliverDeliveryById(id)).toBe('dead');
    const [state] = await sql`SELECT last_error FROM event_deliveries WHERE id=${id}`;
    expect(state.last_error).toBe('outcome_unknown_review_before_replay');
    expect(await deliverDeliveryById(id)).toBe('skipped');
  });
});
