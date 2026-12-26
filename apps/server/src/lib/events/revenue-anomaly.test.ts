import { describe, expect, mock, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';

mock.module('@/db/client', () => ({ db: {} }));

const { evaluateProviderRevenueDrops, runRevenueAnomalyChecks } = await import('./revenue-anomaly');
const { parsePaymentIngestPayload } = await import('@/lib/payments/contracts');

describe('evaluateProviderRevenueDrops', () => {
  test('flags a 100% PayGate drop even while OxaPay settles positive volume', () => {
    const res = evaluateProviderRevenueDrops([
      { provider: 'oxapay', currency: 'usd', gross24hCents: 120_000, grossPrev7dCents: 600_000 },
      { provider: 'paygate', currency: 'usd', gross24hCents: 0, grossPrev7dCents: 45_000 },
      { provider: 'boomfi', currency: 'usd', gross24hCents: 0, grossPrev7dCents: 2_000 }, // below $50 floor
    ]);
    expect(res.totalGross24hCents).toBe(120_000);
    expect(res.droppedProviders).toHaveLength(1);
    expect(res.droppedProviders[0]).toMatchObject({
      provider: 'paygate',
      currency: 'usd',
      isUsd: true,
      gross24hCents: 0,
      grossPrev7dCents: 45_000,
    });
    expect(res.activeProviders).toEqual([
      { provider: 'oxapay', gross24hCents: 120_000, count24h: 1 },
    ]);
  });

  test('never conflates non-USD minor units (e.g. single 6000 CNY charge) with USD dollar floor', () => {
    const singleCny = evaluateProviderRevenueDrops([
      {
        provider: 'waffo',
        currency: 'cny',
        gross24hCents: 0,
        grossPrev7dCents: 6_000,
        count24h: 0,
        countPrev7d: 1,
      },
    ]);
    expect(singleCny.totalGrossPrev7dCents).toBe(0);
    expect(singleCny.droppedProviders).toHaveLength(0);

    // Sustained non-USD volume (>=3 charges) drops to 0 -> alerts in native currency, not USD.
    const sustainedCny = evaluateProviderRevenueDrops([
      {
        provider: 'waffo',
        currency: 'cny',
        gross24hCents: 0,
        grossPrev7dCents: 18_000,
        count24h: 0,
        countPrev7d: 3,
      },
    ]);
    expect(sustainedCny.droppedProviders).toHaveLength(1);
    expect(sustainedCny.droppedProviders[0]).toMatchObject({
      provider: 'waffo',
      currency: 'cny',
      isUsd: false,
      countPrev7d: 3,
    });
    expect(sustainedCny.droppedProviders[0]!.formattedPrev7d).toContain('CNY');
    expect(sustainedCny.droppedProviders[0]!.formattedPrev7d).not.toContain('$');
  });

  test('a $0 succeeded charge in 24h never masks a real revenue drop', () => {
    const res = evaluateProviderRevenueDrops([
      {
        provider: 'stripe',
        currency: 'usd',
        gross24hCents: 0,
        grossPrev7dCents: 10_000,
        count24h: 1, // e.g. $0 coupon/trial charge
        countPrev7d: 5,
      },
    ]);
    expect(res.totalCount24h).toBe(0);
    expect(res.activeProviders).toHaveLength(0);
    expect(res.droppedProviders).toHaveLength(1);
    expect(res.droppedProviders[0]!.provider).toBe('stripe');
  });

  test('normalizes paygate and boomfi as distinct payment providers through ingest contracts', () => {
    const parsed = parsePaymentIngestPayload({
      events: [
        {
          provider: 'paygate',
          external_charge_id: 'pg_1',
          amount_cents: 2500,
          currency: 'usd',
          product_type: 'topup',
          occurred_at: '2026-12-25T09:00:00Z',
        },
        {
          provider: 'boomfi',
          external_charge_id: 'bf_1',
          amount_cents: 5000,
          currency: 'usd',
          product_type: 'topup',
          occurred_at: '2026-12-25T09:05:00Z',
        },
      ],
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.items.map((i) => i.provider)).toEqual(['paygate', 'boomfi']);
    }
  });
});

describe('runRevenueAnomalyChecks', () => {
  test('checks non-Stripe sites without stripe_secret_key and alerts per provider with real siteDomain', async () => {
    const emitted: Array<{ type: string; data: any }> = [];
    const alerts: Array<Record<string, unknown>> = [];

    const mockDb: any = {
      select() {
        let table = '';
        const chain: any = {
          from(t: Table) {
            table = getTableName(t);
            return chain;
          },
          leftJoin() {
            return chain;
          },
          where() {
            return chain;
          },
          groupBy() {
            return chain;
          },
          orderBy() {
            return chain;
          },
          limit() {
            return chain;
          },
          then(resolve: (rows: any[]) => unknown) {
            if (table === 'sites') {
              // Site has NO stripeSecretKey (pure Waffo + OxaPay + PayGate)
              return Promise.resolve([
                {
                  id: 6,
                  orgId: 'org_exampleapp',
                  domain: 'partner.example.com',
                  stripeSecretKey: null,
                },
              ]).then(resolve);
            }
            if (table === 'stripe_charges') {
              return Promise.resolve([
                {
                  provider: 'oxapay',
                  currency: 'usd',
                  gross24h: 85_000,
                  grossPrev7d: 500_000,
                  count24h: 4,
                  countPrev7d: 25,
                },
                {
                  provider: 'paygate',
                  currency: 'usd',
                  gross24h: 0,
                  grossPrev7d: 150_000,
                  count24h: 0,
                  countPrev7d: 10,
                },
              ]).then(resolve);
            }
            if (table === 'stripe_refunds') {
              return Promise.resolve([{ n: 0, total: 0 }]).then(resolve);
            }
            if (table === 'stripe_webhook_events') {
              return Promise.resolve([{ n: 0 }]).then(resolve);
            }
            return Promise.resolve([]).then(resolve);
          },
        };
        return chain;
      },
    };

    const result = await runRevenueAnomalyChecks(new Date('2026-12-25T10:00:00Z'), {
      db: mockDb,
      emitEventFn: async (input) => {
        emitted.push({ type: input.type, data: input.data });
        return { id: 1, uid: 'evt_1', deliveries: 1 } as any;
      },
      upsertIssueFn: async () => ({ issue: {} as any, action: 'created' }),
      resolveIssueFn: async () => null,
      sendOpsAlertFn: async (input) => {
        alerts.push(input as unknown as Record<string, unknown>);
        return true;
      },
    });

    expect(result.sites).toBe(1);
    expect(result.fired).toEqual([{ siteId: 6, metrics: ['revenue_zero_24h:paygate'] }]);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.data.metric).toBe('revenue_zero_24h:paygate');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      code: 'revenue_provider_zero_24h',
      siteId: 6,
      siteDomain: 'partner.example.com',
      scopeKey: 'paygate',
      severity: 'p1',
    });
  });

  test('excludes orphan unknown-currency refunds (unsynced charge) from USD refund spike alerts', async () => {
    const alerts: Array<Record<string, unknown>> = [];
    const mockDb: any = {
      select() {
        let table = '';
        const chain: any = {
          from(t: Table) {
            table = getTableName(t);
            return chain;
          },
          leftJoin: () => chain,
          where: () => chain,
          groupBy: () => chain,
          orderBy: () => chain,
          limit: () => chain,
          then(resolve: (rows: any[]) => unknown) {
            if (table === 'sites') {
              return Promise.resolve([
                { id: 9, orgId: 'org_9', domain: 'example.cn', stripeSecretKey: null },
              ]).then(resolve);
            }
            if (table === 'stripe_charges') {
              return Promise.resolve([
                {
                  provider: 'stripe',
                  currency: 'usd',
                  gross24h: 10_000,
                  grossPrev7d: 10_000,
                  count24h: 2,
                  countPrev7d: 2,
                  total: 10_000,
                },
              ]).then(resolve);
            }
            if (table === 'stripe_refunds') {
              // Orphan refunds whose originating non-USD charge hasn't synced yet -> currency='unknown'
              return Promise.resolve([{ currency: 'unknown', n: 3, total: 3_000 }]).then(resolve);
            }
            return Promise.resolve([]).then(resolve);
          },
        };
        return chain;
      },
    };

    const result = await runRevenueAnomalyChecks(new Date('2026-12-25T10:00:00Z'), {
      db: mockDb,
      emitEventFn: async () => null,
      upsertIssueFn: async () => ({ issue: {} as any, action: 'created' }),
      resolveIssueFn: async () => null,
      sendOpsAlertFn: async (input) => {
        alerts.push(input as unknown as Record<string, unknown>);
        return true;
      },
    });

    expect(result.fired).toEqual([]);
    expect(alerts).toHaveLength(0);
  });
});
