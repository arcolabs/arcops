// One Stripe payment must be one stripe_charges row, whichever writer lands first:
// the Stripe webhook (keyed by `ch_`) or a product's payments/ingest report
// (keyed by `pi_`). CronPulse revenue showed 2x before this (2026-12-08).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from '@/tests/disposable-postgres';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

describePg('stripe charge dedupe across webhook and payments/ingest', () => {
  let sql: postgres.Sql;
  let appClient: postgres.Sql | undefined;
  let db: typeof import('@/db/client').db;
  let dispatchEvent: typeof import('./stripe-router').dispatchEvent;
  let ingestPaymentItem: typeof import('./payments/ingest').ingestPaymentItem;
  let parsePaymentIngestPayload: typeof import('./payments/contracts').parsePaymentIngestPayload;
  let siteId: number;

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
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
    await sql`INSERT INTO organization (id, name, slug, created_at) VALUES ('org-dd', 'DD', 'org-dd', now())`;
    const [user] =
      await sql`INSERT INTO users (email, name) VALUES ('dd@test.dev', 'DD') RETURNING id`;
    const [site] = await sql`
      INSERT INTO sites (domain, name, org_id, user_id) VALUES ('dd.dev', 'DD', 'org-dd', ${user.id}) RETURNING id
    `;
    siteId = site.id;
    db = (await import('@/db/client')).db;
    appClient = (db as any).$client;
    ({ dispatchEvent } = await import('./stripe-router'));
    ({ ingestPaymentItem } = await import('./payments/ingest'));
    ({ parsePaymentIngestPayload } = await import('./payments/contracts'));
  }, 30_000);

  afterAll(async () => {
    await appClient?.end({ timeout: 2 }).catch(() => {});
    await sql?.end({ timeout: 2 }).catch(() => {});
  });

  function webhook(chargeId: string, piId: string) {
    return {
      id: `evt_${chargeId}`,
      object: 'event',
      type: 'charge.succeeded',
      data: {
        object: {
          id: chargeId,
          object: 'charge',
          amount: 1999,
          amount_captured: 1999,
          currency: 'usd',
          status: 'succeeded',
          created: 1765000000,
          customer: 'cus_dd',
          billing_details: { email: 'buyer@example.com' },
          payment_intent: { id: piId, object: 'payment_intent', metadata: { type: 'topup' } },
        },
      },
    } as any;
  }

  function ingestItem(piId: string) {
    const parsed = parsePaymentIngestPayload({
      provider: 'stripe',
      kind: 'charge',
      external_charge_id: piId,
      amount_cents: 1999,
      product_type: 'topup',
      status: 'succeeded',
      occurred_at: '2026-12-01T00:00:00Z',
      customer: { id: 'cus_dd', user_id: 'usr_dd', email: 'buyer@example.com' },
    });
    if (!parsed.ok) throw new Error(`payload rejected: ${parsed.code}`);
    return parsed.items[0]!;
  }

  async function rowsFor(piId: string) {
    return sql`
      SELECT stripe_charge_id, stripe_payment_intent_id, status FROM stripe_charges
      WHERE site_id = ${siteId} AND (stripe_payment_intent_id = ${piId} OR stripe_charge_id = ${piId})
    `;
  }

  test('webhook first, then the product report: one row, report is a duplicate', async () => {
    await dispatchEvent(db, siteId, webhook('ch_dd_1', 'pi_dd_1'));
    const result = await ingestPaymentItem(db, siteId, ingestItem('pi_dd_1'));
    expect(result.duplicate).toBe(true);
    expect(result.charge_id).toBe('ch_dd_1');
    const rows = await rowsFor('pi_dd_1');
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({ stripe_charge_id: 'ch_dd_1', status: 'succeeded' });
  });

  test('product report first, then the webhook: the webhook adopts the row', async () => {
    await ingestPaymentItem(db, siteId, ingestItem('pi_dd_2'));
    await dispatchEvent(db, siteId, webhook('ch_dd_2', 'pi_dd_2'));
    const rows = await rowsFor('pi_dd_2');
    expect(rows.length).toBe(1);
    expect(rows[0]).toMatchObject({
      stripe_charge_id: 'ch_dd_2',
      stripe_payment_intent_id: 'pi_dd_2',
      status: 'succeeded',
    });
  });
  test('a refund reported by payment intent joins the canonical charge', async () => {
    await dispatchEvent(db, siteId, webhook('ch_dd_3', 'pi_dd_3'));
    const parsed = parsePaymentIngestPayload({
      provider: 'stripe',
      kind: 'refund',
      external_charge_id: 'pi_dd_3',
      external_refund_id: 're_dd_3',
      amount_cents: 1999,
      status: 'succeeded',
      occurred_at: '2026-12-01T00:01:00Z',
      customer: { id: 'cus_dd', user_id: 'usr_dd', email: 'buyer@example.com' },
    });
    if (!parsed.ok) throw new Error(`payload rejected: ${parsed.code}`);
    await ingestPaymentItem(db, siteId, parsed.items[0]!);
    const refunds =
      await sql`SELECT stripe_charge_id FROM stripe_refunds WHERE site_id = ${siteId}`;
    expect(refunds.map((r) => r.stripe_charge_id)).toEqual(['ch_dd_3']);
  });

  test('adoption moves refunds and takes the Stripe amount', async () => {
    await sql`
      INSERT INTO stripe_charges (site_id, stripe_charge_id, amount_cents, currency, status, captured_at, created_at)
      VALUES (${siteId}, 'pi_dd_4', 1500, 'usd', 'succeeded', now(), now())
    `;
    await sql`
      INSERT INTO stripe_refunds (site_id, stripe_refund_id, stripe_charge_id, amount_cents, status)
      VALUES (${siteId}, 're_dd_4', 'pi_dd_4', 500, 'succeeded')
    `;
    await dispatchEvent(db, siteId, webhook('ch_dd_4', 'pi_dd_4'));
    const rows = await rowsFor('pi_dd_4');
    expect(rows.length).toBe(1);
    const [charge] =
      await sql`SELECT stripe_charge_id, amount_cents FROM stripe_charges WHERE site_id = ${siteId} AND stripe_charge_id = 'ch_dd_4'`;
    expect(charge.amount_cents).toBe(1999);
    const [refund] =
      await sql`SELECT stripe_charge_id FROM stripe_refunds WHERE stripe_refund_id = 're_dd_4'`;
    expect(refund.stripe_charge_id).toBe('ch_dd_4');
  });
  test('a failed attempt is never promoted by a later success report', async () => {
    await dispatchEvent(db, siteId, {
      ...webhook('ch_dd_5a', 'pi_dd_5'),
      id: 'evt_dd_5a_failed',
      type: 'charge.failed',
      data: { object: { ...webhook('ch_dd_5a', 'pi_dd_5').data.object, status: 'failed' } },
    });
    await ingestPaymentItem(db, siteId, ingestItem('pi_dd_5'));
    await dispatchEvent(db, siteId, webhook('ch_dd_5b', 'pi_dd_5'));
    const settled = await sql`
      SELECT stripe_charge_id FROM stripe_charges
      WHERE site_id = ${siteId} AND status = 'succeeded'
        AND (stripe_payment_intent_id = 'pi_dd_5' OR stripe_charge_id = 'pi_dd_5')
    `;
    expect(settled.map((r) => r.stripe_charge_id)).toEqual(['ch_dd_5b']);
  });

  test('a duplicate report keeps the synced customer attribution', async () => {
    const before =
      await sql`SELECT stripe_customer_id FROM stripe_charges WHERE stripe_charge_id = 'ch_dd_1'`;
    const parsed = parsePaymentIngestPayload({
      provider: 'stripe',
      kind: 'charge',
      external_charge_id: 'pi_dd_1',
      amount_cents: 1999,
      product_type: 'topup',
      status: 'succeeded',
      occurred_at: '2026-12-01T00:00:00Z',
      customer: {},
    });
    if (!parsed.ok) throw new Error(`payload rejected: ${parsed.code}`);
    const result = await ingestPaymentItem(db, siteId, parsed.items[0]!);
    expect(result.duplicate).toBe(true);
    const after =
      await sql`SELECT stripe_customer_id FROM stripe_charges WHERE stripe_charge_id = 'ch_dd_1'`;
    expect(after[0].stripe_customer_id).toBe(before[0].stripe_customer_id);
  });
});
