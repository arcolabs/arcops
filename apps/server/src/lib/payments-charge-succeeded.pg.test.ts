// payments.charge.succeeded emission — real Postgres invariants.
//
// stripe-router forwards a digested domain event for charge.succeeded only:
// charge.updated/captured re-digest the same charge and must stay silent,
// and backfill/reconcile writes never pass through dispatchEvent. These
// tests prove on a real DB:
//   * exactly one event per charge.succeeded dispatch, with a safe payload
//   * delivery expansion respects org + enabled_events matching
//   * charge.updated emits nothing
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

describePg('payments.charge.succeeded — charge success emission via the shared outbox', () => {
  let sql: postgres.Sql;
  let appClient: postgres.Sql | undefined;
  let db: typeof import('@/db/client').db;
  let dispatchEvent: typeof import('./stripe-router').dispatchEvent;
  const ORG_A = 'org-pcs-a';
  let siteA: number;
  const LARK_PAYMENTS = 'we_pcs_lark_payments'; // org A, lark, ['payments.*']
  const LARK_INBOX = 'we_pcs_lark_inbox'; // org A, lark, ['inbox.*'] - must not match

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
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

    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${ORG_A}, 'PCS Org A', 'pcs-org-a', now())
    `;
    const [user] = await sql`
      INSERT INTO users (email, name)
      VALUES ('pcs@test.dev', 'PCS Test')
      RETURNING id
    `;
    const [site] = await sql`
      INSERT INTO sites (domain, name, org_id, user_id)
      VALUES ('pcs-a.dev', 'PCS A', ${ORG_A}, ${user.id})
      RETURNING id
    `;
    siteA = site.id;

    await sql`
      INSERT INTO notification_endpoints
        (endpoint_uid, org_id, transport, name, encrypted_config, enabled_events, site_filter, status)
      VALUES
        (${LARK_PAYMENTS}, ${ORG_A}, 'lark', 'Lark payments', 'test-ciphertext',
         ${JSON.stringify(['payments.*'])}, NULL, 'active'),
        (${LARK_INBOX}, ${ORG_A}, 'lark', 'Lark inbox only', 'test-ciphertext',
         ${JSON.stringify(['inbox.*'])}, NULL, 'active')
    `;

    const client = await import('@/db/client');
    db = client.db;
    appClient = (db as any).$client;
    ({ dispatchEvent } = await import('./stripe-router'));
  }, 30_000);

  afterAll(async () => {
    await appClient?.end({ timeout: 2 }).catch(() => {});
    await sql?.end({ timeout: 2 }).catch(() => {});
  });

  function fakeChargeEvent(type: string, overrides: Record<string, unknown> = {}) {
    return {
      id: `evt_pcs_${type.replaceAll('.', '_')}`,
      object: 'event',
      type,
      data: {
        object: {
          id: 'ch_pcs_1',
          object: 'charge',
          amount: 4900,
          amount_captured: 4900,
          currency: 'usd',
          status: 'succeeded',
          created: 1754700000,
          customer: 'cus_pcs_1',
          receipt_email: null,
          billing_details: { email: 'Buyer@Example.com' },
          payment_intent: { id: 'pi_pcs_1', object: 'payment_intent', metadata: { type: 'topup' } },
          ...overrides,
        },
      },
    } as any;
  }

  async function chargeEvents() {
    return sql`
      SELECT id, org_id, site_id, event_type, payload_json
      FROM outbound_events
      WHERE event_type = 'payments.charge.succeeded'
      ORDER BY id
    `;
  }

  test('charge.succeeded emits exactly one digested event and expands matching deliveries', async () => {
    const result = await dispatchEvent(db, siteA, fakeChargeEvent('charge.succeeded'));
    expect(result.status).toBe('processed');

    const events = await chargeEvents();
    expect(events.length).toBe(1);
    expect(events[0].org_id).toBe(ORG_A);
    expect(events[0].site_id).toBe(siteA);
    expect(events[0].payload_json).toEqual({
      stripeEventId: 'evt_pcs_charge_succeeded',
      stripeEventType: 'charge.succeeded',
      chargeId: 'ch_pcs_1',
      customerId: 'cus_pcs_1',
      customerEmail: 'buyer@example.com',
      amountCents: 4900,
      currency: 'usd',
      productType: 'topup',
    });

    const deliveries = await sql`
      SELECT ne.endpoint_uid, ed.status
      FROM event_deliveries ed
      JOIN notification_endpoints ne ON ne.id = ed.endpoint_id
      WHERE ed.event_id = ${events[0].id}
    `;
    expect(deliveries.length).toBe(1);
    expect(deliveries[0]).toMatchObject({ endpoint_uid: LARK_PAYMENTS, status: 'pending' });

    // The charge row itself was digested with the same classification.
    const [charge] = await sql`
      SELECT product_type, amount_cents FROM stripe_charges WHERE stripe_charge_id = 'ch_pcs_1'
    `;
    expect(charge.product_type).toBe('topup');
    expect(charge.amount_cents).toBe(4900);
  });

  test('charge.updated re-digests the charge but never emits', async () => {
    const result = await dispatchEvent(db, siteA, fakeChargeEvent('charge.updated'));
    expect(result.status).toBe('processed');
    const events = await chargeEvents();
    expect(events.length).toBe(1); // still only the charge.succeeded one
  });
});
