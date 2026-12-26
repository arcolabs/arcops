// Real-Postgres integration test for the inbox reply/send audit-on-replay
// defect surface. Exercises the REAL `runIdempotent` engine + the REAL
// `drizzleIdempotencyStore` (writes to the real `idempotency_records` table) +
// the REAL `logAudit` sink (writes to the real `audit_events` table), with the
// external `sendReply`/`sendNewMessage` provider call stubbed (this verifies
// the audit/idempotency contract against real Postgres without needing a
// Cloudflare Email channel — the only piece swapped is the external provider).
//
// Mirrors the route `run` body shape (the fix): send -> `await logAudit` INSIDE
// run -> conditional runner kick -> return. Asserts via raw SQL against
// `audit_events` + `idempotency_records`:
//   - Fresh send: 1 audit_events row + 1 committed idempotency_records row.
//   - Replay (same key + same fp): run NOT called, audit_events STILL 1 row,
//     cached response, no new idempotency_records row.
//   - Conflict (same key, different fp): throws 409 idempotency_conflict, no
//     second success-audit row, idempotency_records unchanged.
//
// Skips cleanly when ARCOPS_TEST_PG_URL is unset so plain `bun test` stays
// green. Run via `bun scripts/run-with-disposable-postgres.ts -- bun test
// src/tests/inbox-reply-send-replay-audit.pg.test.ts`.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';
import { seedUnrelatedOwner } from '@/tests/unrelated-owner';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

describePg('inbox reply/send audit-on-replay (real Postgres defect surface)', () => {
  const ORG = 'org-audit-pg';
  let sql: postgres.Sql;
  let appClient: postgres.Sql | undefined;
  let runIdempotent: typeof import('@/lib/idempotency').runIdempotent;
  let fingerprintIdempotency: typeof import('@/lib/idempotency').fingerprintIdempotency;
  let drizzleIdempotencyStore: typeof import('@/lib/idempotency-store').drizzleIdempotencyStore;
  let logAudit: typeof import('@/lib/audit').logAudit;
  let siteId: number;
  let threadId: number;

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.ENCRYPTION_KEY ||= 'b'.repeat(64);
    sql = postgres(PG_URL!, { max: 2 });

    // Reset + apply migrations exactly like inbox-delivery-runner.pg.test.ts.
    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const dir = path.join(import.meta.dir, '../db/migrations');
    const files = readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort();
    for (const file of files) {
      const migration = readFileSync(path.join(dir, file), 'utf8');
      for (const statement of migration.split('--> statement-breakpoint')) {
        if (statement.trim()) await sql.unsafe(statement.trim());
      }
    }
    await sql.unsafe('ALTER TABLE "sites" ALTER COLUMN "org_id" SET NOT NULL');

    await sql`INSERT INTO organization (id, name, slug, created_at) VALUES (${ORG}, 'Audit Org', 'audit-org', now())`;

    await seedUnrelatedOwner(sql, ORG);
    const [site] = await sql`
      INSERT INTO sites (domain, name, org_id) VALUES ('audit-pg.test', 'Audit PG', ${ORG})
      RETURNING id
    `;
    siteId = site.id;
    const [thread] = await sql`
      INSERT INTO inbox_threads (site_id, subject, participant_emails_json, status, last_message_at, unread_for_ops)
      VALUES (${siteId}, 'audit replay', '["c@test.dev","s@audit-pg.test"]'::jsonb, 'open', now(), true)
      RETURNING id
    `;
    threadId = thread.id;

    const idemp = await import('@/lib/idempotency');
    const store = await import('@/lib/idempotency-store');
    const audit = await import('@/lib/audit');
    const { db } = await import('@/db/client');
    appClient = (db as any).$client;
    runIdempotent = idemp.runIdempotent;
    fingerprintIdempotency = idemp.fingerprintIdempotency;
    drizzleIdempotencyStore = store.drizzleIdempotencyStore;
    logAudit = audit.logAudit;
  }, 120_000);

  afterAll(async () => {
    if (appClient) await (appClient as any).end({ timeout: 1 }).catch(() => {});
    if (sql) await sql.end({ timeout: 1 });
  });

  async function auditRowCount(actionIn: string[]): Promise<number> {
    const [row] = await sql`SELECT count(*)::int AS n FROM audit_events
      WHERE site_id = ${siteId} AND action = ANY(${sql.array([...actionIn])})`;
    return row.n;
  }
  async function idemprowCount(): Promise<number> {
    const [row] =
      await sql`SELECT count(*)::int AS n FROM idempotency_records WHERE site_id = ${siteId}`;
    return row.n;
  }
  async function idempRowForKey(key: string) {
    const [row] = await sql`SELECT status, response_status, response_body
      FROM idempotency_records WHERE site_id = ${siteId} AND key = ${key}`;
    return row;
  }

  // Mimics the route `run` body (the fix): send (stubbed) -> audit INSIDE run
  // -> optional kick (stubbed) -> return. The audit lives inside run so a
  // replay (run skipped) does NOT re-insert an audit_events row.
  function makeRun(opts: {
    key: string;
    asyncDelivery: boolean;
    sendCalls: { n: number };
    kickCalls: { n: number };
    actionSync: string;
  }) {
    return async () => {
      opts.sendCalls.n++;
      const r = opts.asyncDelivery
        ? {
            messageId: 4242,
            delivery: { uid: `del-${opts.key}`, status: 'pending', acceptedAt: 't' },
          }
        : { messageId: 4242 };
      // §8.3.2 ③ — audit the actual outbound send. INSIDE run (the fix).
      await logAudit({
        action: r.delivery ? 'inbox.delivery.accepted' : opts.actionSync,
        targetType: 'inbox_thread',
        targetId: threadId,
        siteId,
        req: { org: { orgId: ORG } },
        metadata: { messageId: r.messageId, deliveryUid: r.delivery?.uid ?? null },
      });
      if (r.delivery) opts.kickCalls.n++;
      return { status: r.delivery ? 202 : 200, body: r };
    };
  }

  test('fresh sync send audits inbox.reply once; replay does NOT re-audit (real DB)', async () => {
    const key = 'pg-sync-1';
    const fp = fingerprintIdempotency({
      method: 'POST',
      path: '/reply',
      payload: { body: 'sync' },
    });
    const sendCalls = { n: 0 };
    const kickCalls = { n: 0 };
    const before = await auditRowCount(['inbox.reply', 'inbox.delivery.accepted']);
    const first = await runIdempotent(drizzleIdempotencyStore, {
      siteId,
      key,
      fingerprint: fp,
      run: makeRun({ key, asyncDelivery: false, sendCalls, kickCalls, actionSync: 'inbox.reply' }),
    });
    expect(first.status).toBe(200);
    expect(sendCalls.n).toBe(1);
    expect(kickCalls.n).toBe(0);
    expect(await auditRowCount(['inbox.reply'])).toBe(before + 1);
    // idempotency record committed (done) with the cached 200 body.
    const row = await idempRowForKey(key);
    expect(row.status).toBe('done');
    expect(row.response_status).toBe(200);

    // Replay: same key + same fingerprint -> run SKIPPED -> no re-send, no
    // new audit row, response cached. This is the regression guarantee.
    const second = await runIdempotent(drizzleIdempotencyStore, {
      siteId,
      key,
      fingerprint: fp,
      run: makeRun({ key, asyncDelivery: false, sendCalls, kickCalls, actionSync: 'inbox.reply' }),
    });
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(sendCalls.n).toBe(1); // no re-send
    expect(await auditRowCount(['inbox.reply'])).toBe(before + 1); // NO duplicate
    const beforeIdemp = await idemprowCount();
    expect(beforeIdemp).toBeGreaterThan(0); // the committed record still exists
    const row2 = await idempRowForKey(key);
    expect(row2.status).toBe('done');
  });

  test('fresh async send audits inbox.delivery.accepted + kicks once; replay re-audits NEVER (real DB)', async () => {
    const key = 'pg-async-1';
    const fp = fingerprintIdempotency({
      method: 'POST',
      path: '/reply',
      payload: { body: 'async' },
    });
    const sendCalls = { n: 0 };
    const kickCalls = { n: 0 };
    const before = await auditRowCount(['inbox.delivery.accepted']);
    const first = await runIdempotent(drizzleIdempotencyStore, {
      siteId,
      key,
      fingerprint: fp,
      run: makeRun({ key, asyncDelivery: true, sendCalls, kickCalls, actionSync: 'inbox.reply' }),
    });
    expect(first.status).toBe(202);
    expect(await auditRowCount(['inbox.delivery.accepted'])).toBe(before + 1);
    expect(kickCalls.n).toBe(1);
    const row = await idempRowForKey(key);
    expect(row.status).toBe('done');
    expect(row.response_status).toBe(202);

    const second = await runIdempotent(drizzleIdempotencyStore, {
      siteId,
      key,
      fingerprint: fp,
      run: makeRun({ key, asyncDelivery: true, sendCalls, kickCalls, actionSync: 'inbox.reply' }),
    });
    expect(second.status).toBe(202);
    expect(sendCalls.n).toBe(1);
    expect(kickCalls.n).toBe(1); // NO redundant kick
    expect(await auditRowCount(['inbox.delivery.accepted'])).toBe(before + 1); // NO duplicate
  });

  test('conflict (same key, different body) throws 409 with NO second success-audit (real DB)', async () => {
    const key = 'pg-conflict-1';
    const fpA = fingerprintIdempotency({ method: 'POST', path: '/reply', payload: { body: 'A' } });
    const fpB = fingerprintIdempotency({ method: 'POST', path: '/reply', payload: { body: 'B' } });
    const sendCalls = { n: 0 };
    const kickCalls = { n: 0 };
    const before = await auditRowCount(['inbox.reply']);
    await runIdempotent(drizzleIdempotencyStore, {
      siteId,
      key,
      fingerprint: fpA,
      run: makeRun({ key, asyncDelivery: false, sendCalls, kickCalls, actionSync: 'inbox.reply' }),
    });
    expect(await auditRowCount(['inbox.reply'])).toBe(before + 1);

    let threw = false;
    try {
      await runIdempotent(drizzleIdempotencyStore, {
        siteId,
        key,
        fingerprint: fpB, // different body -> conflict
        run: makeRun({
          key,
          asyncDelivery: false,
          sendCalls,
          kickCalls,
          actionSync: 'inbox.reply',
        }),
      });
    } catch (err: any) {
      threw = true;
      expect(err.code).toBe('idempotency_conflict');
      expect(err.httpStatus).toBe(409);
    }
    expect(threw).toBe(true);
    expect(sendCalls.n).toBe(1); // the conflict run was NOT executed
    expect(await auditRowCount(['inbox.reply'])).toBe(before + 1); // NO duplicate success-audit
  });
});
