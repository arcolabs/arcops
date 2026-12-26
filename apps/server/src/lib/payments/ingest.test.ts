import { describe, expect, mock, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { DBOrTx } from '@/db/types';

mock.module('@/db/client', () => ({ db: {} }));
const { parsePaymentIngestPayload } = await import('@/lib/payments/contracts');
const { ingestPaymentBatch } = await import('@/lib/payments/ingest');

interface PaymentStore {
  nextId: number;
  customers: Array<Record<string, any>>;
  webhookEvents: Array<Record<string, any>>;
  charges: Array<Record<string, any>>;
  refunds: Array<Record<string, any>>;
  subscriptions: Array<Record<string, any>>;
  other: Array<Record<string, any>>;
}

const dialect = new PgDialect();

function snakeToCamel(s: string): string {
  return s.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
}

function createFakePaymentDb(store: PaymentStore): DBOrTx {
  function rowsFor(tableName: string): Array<Record<string, any>> {
    switch (tableName) {
      case 'stripe_customers':
        return store.customers;
      case 'stripe_webhook_events':
        return store.webhookEvents;
      case 'stripe_charges':
        return store.charges;
      case 'stripe_refunds':
        return store.refunds;
      case 'stripe_subscriptions':
        return store.subscriptions;
      default:
        return store.other;
    }
  }

  function matchesWhere(row: Record<string, any>, whereExpr: any): boolean {
    if (!whereExpr) return true;
    const { sql: rawSql, params } = dialect.sqlToQuery(whereExpr);
    const clauses = rawSql.split(/\s+and\s+/i);
    let idx = 0;
    for (const clause of clauses) {
      const eqMatch = clause.match(/"([a-z0-9_]+)"\s*=\s*\$\d+/i);
      if (eqMatch) {
        const expected = params[idx++];
        if (row[snakeToCamel(eqMatch[1]!)] !== expected) return false;
        continue;
      }
      idx += (clause.match(/\$\d+/g) ?? []).length;
    }
    return true;
  }

  const db: any = {
    transaction: async (fn: (tx: any) => Promise<any>) => fn(db),
    execute: async () => ({ rows: [] }),
    select: () => {
      let target = '';
      let predicate: any;
      let maxRows = Infinity;
      const q: any = {
        from: (t: unknown) => {
          target = getTableName(t as Table);
          return q;
        },
        innerJoin: () => q,
        where: (w: any) => {
          predicate = w;
          return q;
        },
        orderBy: () => q,
        limit: (n: number) => {
          maxRows = n;
          return q;
        },
        then: (resolve: (val: any) => void, reject: (err: any) => void) => {
          try {
            if (
              target !== 'stripe_customers' &&
              target !== 'stripe_webhook_events' &&
              target !== 'stripe_charges' &&
              target !== 'stripe_refunds' &&
              target !== 'stripe_subscriptions'
            ) {
              resolve([]);
              return;
            }
            resolve(
              rowsFor(target)
                .filter((r) => matchesWhere(r, predicate))
                .slice(0, maxRows)
                .map((r) => ({ ...r })),
            );
          } catch (err) {
            reject(err);
          }
        },
      };
      return q;
    },
    insert: (t: unknown) => {
      const target = getTableName(t as Table);
      return {
        values: (vals: any) => {
          let onConflictUpdate = false;
          let onConflictNothing = false;
          const runInsert = () => {
            const rows = rowsFor(target);
            const list = Array.isArray(vals) ? vals : [vals];
            const out: any[] = [];
            for (const v of list) {
              let existing: Record<string, any> | undefined;
              if (target === 'stripe_customers') {
                existing = rows.find(
                  (r) => r.siteId === v.siteId && r.stripeCustomerId === v.stripeCustomerId,
                );
              } else if (target === 'stripe_webhook_events') {
                existing = rows.find(
                  (r) => r.siteId === v.siteId && r.stripeEventId === v.stripeEventId,
                );
              } else if (target === 'stripe_charges') {
                existing = rows.find(
                  (r) => r.siteId === v.siteId && r.stripeChargeId === v.stripeChargeId,
                );
              } else if (target === 'stripe_refunds') {
                existing = rows.find(
                  (r) => r.siteId === v.siteId && r.stripeRefundId === v.stripeRefundId,
                );
              } else if (target === 'stripe_subscriptions') {
                existing = rows.find(
                  (r) => r.siteId === v.siteId && r.stripeSubscriptionId === v.stripeSubscriptionId,
                );
              }

              if (existing) {
                if (onConflictNothing) continue;
                if (onConflictUpdate) {
                  for (const [k, val] of Object.entries(v)) {
                    if (val !== undefined) existing[k] = val;
                  }
                  out.push(existing);
                  continue;
                }
              }
              const row = { id: store.nextId++, ...v };
              rows.push(row);
              out.push(row);
            }
            return out;
          };
          const chain: any = {
            onConflictDoNothing: () => {
              onConflictNothing = true;
              return chain;
            },
            onConflictDoUpdate: () => {
              onConflictUpdate = true;
              return chain;
            },
            returning: () => Promise.resolve(runInsert()),
            then: (resolve: (val: any) => void, reject: (err: any) => void) => {
              try {
                resolve(runInsert());
              } catch (err) {
                reject(err);
              }
            },
          };
          return chain;
        },
      };
    },
  };
  return db as DBOrTx;
}

describe('ingestPaymentBatch persistence', () => {
  test('persists multi-currency charges, non-colliding partial refunds, and subscription MRR lifecycle', async () => {
    const store: PaymentStore = {
      nextId: 1,
      customers: [],
      webhookEvents: [],
      charges: [],
      refunds: [],
      subscriptions: [],
      other: [],
    };
    const db = createFakePaymentDb(store);

    const parsed = parsePaymentIngestPayload([
      {
        provider: 'waffo',
        kind: 'charge',
        external_charge_id: 'chg_eur_1',
        amount_cents: 4999,
        currency: 'EUR',
        amount_usd_cents: 5400,
        product_type: 'one_time',
        occurred_at: '2026-12-01T10:00:00Z',
        email: 'eu@example.com',
      },
      {
        provider: 'waffo',
        kind: 'refund',
        external_charge_id: 'chg_eur_1',
        external_refund_id: 'ref_1',
        amount_cents: 1000,
        currency: 'EUR',
        occurred_at: '2026-12-02T10:00:00Z',
      },
      {
        provider: 'waffo',
        kind: 'refund',
        external_charge_id: 'chg_eur_1',
        external_refund_id: 'ref_2',
        amount_cents: 1500,
        currency: 'EUR',
        occurred_at: '2026-12-03T10:00:00Z',
      },
      {
        provider: 'lemonsqueezy',
        kind: 'subscription_active',
        external_subscription_id: 'sub_annual_1',
        amount_cents: 24000,
        currency: 'USD',
        interval: 'year',
        interval_count: 1,
        occurred_at: '2026-12-04T00:00:00Z',
        email: 'subscriber@example.com',
      },
    ]);

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const batch1 = await ingestPaymentBatch(db, 1, parsed.items);
    expect(batch1.processed).toBe(4);
    expect(batch1.duplicates).toBe(0);

    // Multi-currency preserved on stripe_charges
    expect(store.charges).toHaveLength(1);
    expect(store.charges[0]?.currency).toBe('eur');
    expect(store.charges[0]?.amountCents).toBe(4999);

    // Partial refunds stored as two distinct rows with distinct refund IDs
    expect(store.refunds).toHaveLength(2);
    expect(store.refunds.map((r) => r.stripeRefundId)).toEqual([
      'waffo:ref:ref_1',
      'waffo:ref:ref_2',
    ]);
    expect(store.refunds.map((r) => r.amountCents)).toEqual([1000, 1500]);

    // Annual subscription normalized to monthly MRR (24000 / 12 = 2000 cents/mo)
    expect(store.subscriptions).toHaveLength(1);
    expect(store.subscriptions[0]?.stripeSubscriptionId).toBe('lemonsqueezy:sub_annual_1');
    expect(store.subscriptions[0]?.status).toBe('active');
    expect(store.subscriptions[0]?.mrrCents).toBe(2000);

    // Cancellation zeroes out MRR while preserving history
    const cancelParsed = parsePaymentIngestPayload({
      provider: 'lemonsqueezy',
      kind: 'subscription_canceled',
      external_subscription_id: 'sub_annual_1',
      cancel_at_period_end: true,
      occurred_at: '2026-12-06T00:00:00Z',
    });
    expect(cancelParsed.ok).toBe(true);
    if (!cancelParsed.ok) return;

    const batch2 = await ingestPaymentBatch(db, 1, cancelParsed.items);
    expect(batch2.processed).toBe(1);
    expect(store.subscriptions[0]?.status).toBe('canceled');
    expect(store.subscriptions[0]?.mrrCents).toBe(0);
    expect(store.subscriptions[0]?.cancelAtPeriodEnd).toBe(true);
  });

  test('allows pending->succeeded charge progression, deduplicates exact replays, and blocks stale subscription reactivation', async () => {
    const store: PaymentStore = {
      nextId: 1,
      customers: [],
      webhookEvents: [],
      charges: [],
      refunds: [],
      subscriptions: [],
      other: [],
    };
    const db = createFakePaymentDb(store);

    const pendingCharge = parsePaymentIngestPayload({
      provider: 'waffo',
      kind: 'charge',
      external_charge_id: 'chg_prog_1',
      status: 'pending',
      amount_cents: 1500,
      currency: 'USD',
      product_type: 'topup',
      occurred_at: '2026-12-02T10:00:00Z',
    });
    const succeededCharge = parsePaymentIngestPayload({
      provider: 'waffo',
      kind: 'charge',
      external_charge_id: 'chg_prog_1',
      status: 'succeeded',
      amount_cents: 1500,
      currency: 'USD',
      product_type: 'topup',
      occurred_at: '2026-12-02T10:01:00Z',
    });
    expect(pendingCharge.ok && succeededCharge.ok).toBe(true);
    if (!pendingCharge.ok || !succeededCharge.ok) return;

    const rPending = await ingestPaymentBatch(db, 1, pendingCharge.items);
    expect(rPending.processed).toBe(1);
    expect(store.charges[0]?.status).toBe('pending');

    const rSucceeded = await ingestPaymentBatch(db, 1, succeededCharge.items);
    expect(rSucceeded.processed).toBe(1);
    expect(store.charges[0]?.status).toBe('succeeded');

    const rReplay = await ingestPaymentBatch(db, 1, succeededCharge.items);
    expect(rReplay.duplicates).toBe(1);

    const cancelFirst = parsePaymentIngestPayload({
      provider: 'lemonsqueezy',
      kind: 'subscription_canceled',
      external_subscription_id: 'sub_ooo_1',
      occurred_at: '2026-12-06T12:00:00Z',
    });
    const staleActive = parsePaymentIngestPayload({
      provider: 'lemonsqueezy',
      kind: 'subscription_active',
      external_subscription_id: 'sub_ooo_1',
      amount_cents: 24000,
      currency: 'USD',
      interval: 'year',
      occurred_at: '2026-12-01T12:00:00Z',
    });
    expect(cancelFirst.ok && staleActive.ok).toBe(true);
    if (!cancelFirst.ok || !staleActive.ok) return;

    await ingestPaymentBatch(db, 1, cancelFirst.items);
    const rStale = await ingestPaymentBatch(db, 1, staleActive.items);
    expect(rStale.duplicates).toBe(1);
    expect(store.subscriptions[0]?.status).toBe('canceled');
    expect(store.subscriptions[0]?.mrrCents).toBe(0);
  });

  test('replays never create orphan customer rows and max-length 200-char PayGate charge/refund IDs transition cleanly', async () => {
    const store: PaymentStore = {
      nextId: 1,
      customers: [],
      webhookEvents: [],
      charges: [],
      refunds: [],
      subscriptions: [],
      other: [],
    };
    const db = createFakePaymentDb(store);

    const longChargeId = `pg_${'a'.repeat(197)}`; // exact 200 chars
    const longRefundId = `rf_${'b'.repeat(197)}`; // exact 200 chars

    const p1 = parsePaymentIngestPayload({
      provider: 'paygate',
      kind: 'charge',
      external_charge_id: longChargeId,
      status: 'pending',
      amount_cents: 4500,
      currency: 'USD',
      product_type: 'topup',
      occurred_at: '2026-12-25T09:00:00Z',
      customer: { id: 'cust_orig' },
    });
    const p2 = parsePaymentIngestPayload({
      provider: 'paygate',
      kind: 'charge',
      external_charge_id: longChargeId,
      status: 'succeeded',
      amount_cents: 4500,
      currency: 'USD',
      product_type: 'topup',
      occurred_at: '2026-12-25T09:01:00Z',
      customer: { id: 'cust_alt' },
    });
    const pReplayDiffCust = parsePaymentIngestPayload({
      provider: 'paygate',
      kind: 'charge',
      external_charge_id: longChargeId,
      status: 'succeeded',
      amount_cents: 4500,
      currency: 'USD',
      product_type: 'topup',
      occurred_at: '2026-12-25T09:01:00Z',
      customer: { id: 'cust_replay_orphan' },
    });
    const rPending = parsePaymentIngestPayload({
      provider: 'paygate',
      kind: 'refund',
      external_charge_id: longChargeId,
      external_refund_id: longRefundId,
      status: 'pending',
      amount_cents: 1000,
      currency: 'USD',
      occurred_at: '2026-12-25T09:05:00Z',
      customer: { id: 'cust_orig' },
    });
    const rSucceeded = parsePaymentIngestPayload({
      provider: 'paygate',
      kind: 'refund',
      external_charge_id: longChargeId,
      external_refund_id: longRefundId,
      status: 'succeeded',
      amount_cents: 1000,
      currency: 'USD',
      occurred_at: '2026-12-25T09:06:00Z',
      customer: { id: 'cust_orig' },
    });
    expect(p1.ok && p2.ok && pReplayDiffCust.ok && rPending.ok && rSucceeded.ok).toBe(true);
    if (!p1.ok || !p2.ok || !pReplayDiffCust.ok || !rPending.ok || !rSucceeded.ok) return;

    const b1 = await ingestPaymentBatch(db, 1, p1.items);
    expect(b1.processed).toBe(1);
    expect(store.customers).toHaveLength(1);
    expect(store.charges[0]?.status).toBe('pending');

    // Status transition on 200-char charge ID must succeed and reuse original customer.
    const b2 = await ingestPaymentBatch(db, 1, p2.items);
    expect(b2.processed).toBe(1);
    expect(store.charges[0]?.status).toBe('succeeded');
    expect(store.customers).toHaveLength(1);

    // Exact replay with a different customer.id must NOT create an orphan customer row.
    const b3 = await ingestPaymentBatch(db, 1, pReplayDiffCust.items);
    expect(b3.duplicates).toBe(1);
    expect(store.customers).toHaveLength(1);

    // 200-char refund ID transitions pending -> succeeded cleanly.
    const br1 = await ingestPaymentBatch(db, 1, rPending.items);
    const br2 = await ingestPaymentBatch(db, 1, rSucceeded.items);
    expect(br1.processed).toBe(1);
    expect(br2.processed).toBe(1);
    expect(store.refunds[0]?.status).toBe('succeeded');
    expect(store.customers).toHaveLength(1);
  });
});
