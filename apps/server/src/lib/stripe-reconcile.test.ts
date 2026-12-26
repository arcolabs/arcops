import { describe, expect, mock, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import type Stripe from 'stripe';

// The module opens a DB client at import time; the logic under test uses injected fake DBs.
mock.module('@/db/client', () => ({ db: {} }));
const {
  refreshOpenSubscriptions,
  resolveOpenSubscriptionRefreshPlan,
  retireUnboundSiteSubscriptions,
  reconcileSite,
  reconcileAllSites,
} = await import('./stripe-reconcile');

function sub(id: string, status: string): Stripe.Subscription {
  return { id, status } as unknown as Stripe.Subscription;
}

describe('refreshOpenSubscriptions (arcops-server#480)', () => {
  test('saves the current Stripe state of stale open rows and detaches rows the bound account no longer has', async () => {
    const remote = new Map([
      ['sub_canceled_upstream', sub('sub_canceled_upstream', 'canceled')],
      ['sub_still_active', sub('sub_still_active', 'active')],
    ]);
    const saved: Array<[string, string]> = [];
    const detached: string[] = [];

    const count = await refreshOpenSubscriptions({
      listStale: async () => ['sub_canceled_upstream', 'sub_from_old_account', 'sub_still_active'],
      retrieve: async (id) => {
        const s = remote.get(id);
        if (!s)
          throw Object.assign(new Error('No such subscription'), {
            code: 'resource_missing',
            statusCode: 404,
          });
        return s;
      },
      save: async (s) => {
        saved.push([s.id, s.status]);
      },
      markDetached: async (id) => {
        detached.push(id);
      },
    });

    expect(saved).toEqual([
      ['sub_canceled_upstream', 'canceled'],
      ['sub_still_active', 'active'],
    ]);
    expect(detached).toEqual(['sub_from_old_account']);
    expect(count).toBe(3);
  });

  test('does not detach on transient Stripe errors', async () => {
    const detached: string[] = [];
    await expect(
      refreshOpenSubscriptions({
        listStale: async () => ['sub_x'],
        retrieve: async () => {
          throw Object.assign(new Error('rate limited'), { statusCode: 429 });
        },
        save: async () => {},
        markDetached: async (id) => {
          detached.push(id);
        },
      }),
    ).rejects.toThrow('rate limited');
    expect(detached).toEqual([]);
  });
});

describe('reconcile account change & unbound retirement (arcops-server#480)', () => {
  test('resolveOpenSubscriptionRefreshPlan bypasses 6h window and resets sinceUnix on key/binding change', () => {
    const now = new Date('2026-11-22T12:00:00Z');
    const oneHourAgo = new Date('2026-11-22T11:00:00Z');
    const tenMinAgo = new Date('2026-11-22T11:50:00Z');
    const twoHoursAgo = new Date('2026-11-22T10:00:00Z');

    // Changed after last reconcile -> bypass 6h throttle + full stream cursor reset
    expect(
      resolveOpenSubscriptionRefreshPlan({
        stripeLastReconciledAt: oneHourAgo,
        bindingOrKeyChangedAt: tenMinAgo,
        now,
      }),
    ).toEqual({
      bypassFreshnessThrottle: true,
      sinceUnix: null,
      staleBefore: new Date(now.getTime() - 6 * 60 * 60 * 1000),
    });

    // Unchanged since last reconcile -> keep 6h throttle + 5m overlap cursor
    expect(
      resolveOpenSubscriptionRefreshPlan({
        stripeLastReconciledAt: oneHourAgo,
        bindingOrKeyChangedAt: twoHoursAgo,
        now,
      }),
    ).toEqual({
      bypassFreshnessThrottle: false,
      sinceUnix: Math.floor(oneHourAgo.getTime() / 1000) - 300,
      staleBefore: new Date(now.getTime() - 6 * 60 * 60 * 1000),
    });

    // Never reconciled -> bypass 6h throttle so fresh prior-account rows are checked
    expect(
      resolveOpenSubscriptionRefreshPlan({
        stripeLastReconciledAt: null,
        bindingOrKeyChangedAt: null,
        now,
      }),
    ).toEqual({
      bypassFreshnessThrottle: true,
      sinceUnix: null,
      staleBefore: new Date(now.getTime() - 6 * 60 * 60 * 1000),
    });
  });

  test('retireUnboundSiteSubscriptions locks site FOR UPDATE and aborts if concurrently bound', async () => {
    const dialect = new PgDialect();
    const calls: Array<{ sql: string; params: unknown[]; status?: unknown }> = [];
    const execSqls: string[] = [];

    const makeFakeConn = (lockedSite: {
      id: number;
      stripe_secret_key: string | null;
      stripe_webhook_secret: string | null;
    }) =>
      ({
        transaction: async (fn: (tx: any) => Promise<number>) =>
          fn({
            execute: async (q: any) => {
              execSqls.push(dialect.sqlToQuery(q).sql);
              return [lockedSite];
            },
            update: () => ({
              set: (values: Record<string, unknown>) => ({
                where: (whereExpr: any) => ({
                  returning: async () => {
                    const rendered = dialect.sqlToQuery(whereExpr);
                    calls.push({
                      sql: rendered.sql,
                      params: rendered.params,
                      status: values.status,
                    });
                    return [{ id: 10 }, { id: 11 }];
                  },
                }),
              }),
            }),
          }),
      }) as any;

    const count = await retireUnboundSiteSubscriptions(
      makeFakeConn({ id: 42, stripe_secret_key: null, stripe_webhook_secret: null }),
      42,
      { v2Enabled: false },
    );
    expect(count).toBe(2);
    expect(execSqls[0]).toContain('FOR UPDATE');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.status).toBe('detached');
    expect(calls[0]?.params).toContain(42);
    expect(calls[0]?.params).toContain('active');
    expect(calls[0]?.params).toContain('past_due');
    expect(calls[0]?.params).toContain('trialing');
    expect(calls[0]?.params).not.toContain('canceled');

    // Concurrent key/binding added before FOR UPDATE -> abort without detaching.
    calls.length = 0;
    const abortedCount = await retireUnboundSiteSubscriptions(
      makeFakeConn({ id: 42, stripe_secret_key: 'enc_new_key', stripe_webhook_secret: 'whsec' }),
      42,
      {
        v2Enabled: false,
        isLegacyRouteAllowed: async () => true,
      },
    );
    expect(abortedCount).toBe(0);
    expect(calls).toHaveLength(0);
  });

  test('reconcileSite rechecks <6h-fresh rows without SQL NOT IN, and skips stripeLastReconciledAt if key rotates mid-run', async () => {
    const dialect = new PgDialect();
    const freshUpdatedAt = new Date(Date.now() - 10 * 60 * 1000); // 10m ago (<6h)
    const lastReconcileAt = new Date(Date.now() - 30 * 60 * 1000);
    const bindingChangedAt = new Date(Date.now() - 5 * 60 * 1000);

    const rows = new Map<string, { status: string; updatedAt: Date }>([
      ['sub_seen_in_stream', { status: 'active', updatedAt: freshUpdatedAt }],
      ['sub_from_old_account', { status: 'active', updatedAt: freshUpdatedAt }],
      ['sub_concurrent_webhook', { status: 'active', updatedAt: freshUpdatedAt }],
    ]);

    let siteKeyInDb: string | null = 'enc_new_key';
    let lastReconciledUpdated = 0;
    const selectCalls: Array<{ sql: string; params: unknown[] }> = [];
    const makeTx = () => ({
      execute: async (query: any) => {
        const rendered = dialect.sqlToQuery(query);
        if (rendered.sql.includes('FROM sites')) {
          return [
            {
              id: 15,
              stripe_secret_key: siteKeyInDb,
              stripe_secret_key_credential_version: 1,
            },
          ];
        }
        const subId = rendered.params.find((p) => typeof p === 'string') as string | undefined;
        // Simulate a concurrent webhook writing a newer timestamp before FOR UPDATE
        if (subId === 'sub_concurrent_webhook') {
          return [{ updated_at: new Date(freshUpdatedAt.getTime() + 60_000) }];
        }
        const row = subId ? rows.get(subId) : undefined;
        return row ? [{ updated_at: row.updatedAt }] : [];
      },
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: async (whereExpr: any) => {
            const rendered = dialect.sqlToQuery(whereExpr);
            if ('stripeLastReconciledAt' in values) {
              lastReconciledUpdated++;
              return;
            }
            const subId = rendered.params.find((p) => typeof p === 'string') as string | undefined;
            if (subId && rows.has(subId) && typeof values.status === 'string') {
              rows.set(subId, { status: values.status, updatedAt: new Date() });
            }
          },
        }),
      }),
      insert: () => ({
        values: () => ({
          onConflictDoUpdate: async () => [],
        }),
      }),
    });

    const fakeDb = {
      select: () => ({
        from: () => ({
          where: async (whereExpr: any) => {
            const rendered = dialect.sqlToQuery(whereExpr);
            selectCalls.push(rendered);
            return [...rows.entries()].map(([id, r]) => ({ id, updatedAt: r.updatedAt }));
          },
        }),
      }),
      update: () => ({
        set: () => ({
          where: async () => [],
        }),
      }),
      transaction: async (fn: (tx: any) => Promise<unknown>) => fn(makeTx()),
    } as any;

    const emptyList = () => (async function* () {})() as unknown as Stripe.ApiListPromise<any>;
    const subListWithOneSeen = () =>
      (async function* () {
        yield {
          id: 'sub_seen_in_stream',
          status: 'active',
          customer: 'cus_1',
          items: { data: [] },
          metadata: {},
          created: Math.floor(Date.now() / 1000),
          cancel_at_period_end: false,
        };
      })() as unknown as Stripe.ApiListPromise<any>;
    const retrieveCalls: string[] = [];
    const fakeStripe = {
      customers: { list: emptyList },
      subscriptions: {
        list: subListWithOneSeen,
        retrieve: async (id: string) => {
          retrieveCalls.push(id);
          throw Object.assign(new Error('No such subscription'), {
            code: 'resource_missing',
            statusCode: 404,
          });
        },
      },
      invoices: { list: emptyList },
      charges: { list: emptyList },
      refunds: { list: emptyList },
      disputes: { list: emptyList },
    } as unknown as Stripe;

    const res = await reconcileSite(
      {
        id: 15,
        stripeSecretKey: 'enc_new_key',
        stripeSecretKeyCredentialVersion: 1,
        stripeLastReconciledAt: lastReconcileAt,
      },
      {
        db: fakeDb,
        isV2Enabled: () => false,
        getApiKey: async () => 'sk_test_new_account',
        siteStripeContext: null,
        bindingChangedAt,
        createStripe: () => fakeStripe,
      },
    );

    expect(res.error).toBeUndefined();
    expect(lastReconciledUpdated).toBe(1);
    // `sub_seen_in_stream` was filtered out in JS without SQL NOT IN (...)
    expect(selectCalls[0]?.sql).not.toContain('not in');
    expect(selectCalls[0]?.sql).not.toContain('"updated_at" <');
    expect(retrieveCalls).toEqual(['sub_from_old_account', 'sub_concurrent_webhook']);
    expect(rows.get('sub_from_old_account')?.status).toBe('detached');
    expect(rows.get('sub_concurrent_webhook')?.status).toBe('active');

    // When key rotates mid-run before final watermark update, abort without advancing stripeLastReconciledAt.
    lastReconciledUpdated = 0;
    siteKeyInDb = 'enc_rotated_mid_run';
    const rotatedRes = await reconcileSite(
      {
        id: 15,
        stripeSecretKey: 'enc_new_key',
        stripeSecretKeyCredentialVersion: 1,
        stripeLastReconciledAt: lastReconcileAt,
      },
      {
        db: fakeDb,
        isV2Enabled: () => false,
        getApiKey: async () => 'sk_test_new_account',
        siteStripeContext: null,
        bindingChangedAt: new Date(lastReconcileAt.getTime() - 60_000),
        createStripe: () =>
          ({
            ...fakeStripe,
            subscriptions: { list: emptyList, retrieve: fakeStripe.subscriptions.retrieve },
          }) as unknown as Stripe,
      },
    );
    expect(rotatedRes.error).toBe('stripe_credential_rotated');
    expect(lastReconciledUpdated).toBe(0);
    expect(selectCalls[1]?.sql).toContain('"updated_at" <');
  });

  test('reconcileAllSites includes unbound sites with open subscriptions and reconcileSite retires them inside a locked tx', async () => {
    const dialect = new PgDialect();
    const whereSqls: string[] = [];
    let retiredCount = 0;

    const fakeDb = {
      select: () => ({
        from: () => ({
          where: async (whereExpr: any) => {
            whereSqls.push(dialect.sqlToQuery(whereExpr).sql);
            return [
              {
                id: 77,
                stripeSecretKey: null,
                stripeSecretKeyCiphertextKeyId: null,
                stripeSecretKeyCredentialVersion: 1,
                stripeLastReconciledAt: new Date('2026-11-22T00:00:00Z'),
              },
            ];
          },
        }),
      }),
      transaction: async (fn: (tx: any) => Promise<number>) =>
        fn({
          execute: async () => [{ id: 77, stripe_secret_key: null, stripe_webhook_secret: null }],
          select: () => ({
            from: () => ({
              where: () => ({
                limit: async () => [],
              }),
            }),
          }),
          update: () => ({
            set: () => ({
              where: () => ({
                returning: async () => {
                  retiredCount = 2;
                  return [{ id: 1 }, { id: 2 }];
                },
              }),
            }),
          }),
        }),
    } as any;

    const results = await reconcileAllSites({
      db: fakeDb,
      isV2Enabled: () => true,
      reconcileSiteFn: (site, opts) =>
        reconcileSite(site, {
          ...opts,
          isV2Enabled: () => true,
          resolveRuntimeRoute: async () => null,
        }),
    });

    expect(whereSqls[0]).toContain('EXISTS');
    expect(whereSqls[0]).toContain('stripe_subscriptions');
    expect(results.sites).toBe(1);
    expect(results.results[0]).toEqual({
      site_id: 77,
      pulled: { customers: 0, subscriptions: 0, invoices: 0, charges: 0, refunds: 0, disputes: 0 },
      retired_subscriptions: 2,
    });
    expect(retiredCount).toBe(2);
  });

  test('reconcileSite preserves subscriptions and reports error if key exists & is allowed yet fails decryption', async () => {
    let updateCalled = false;
    const fakeDb = {
      update: () => {
        updateCalled = true;
        return {};
      },
    } as any;

    const res = await reconcileSite(
      {
        id: 88,
        stripeSecretKey: 'ciphertext_present',
        stripeLastReconciledAt: null,
      },
      {
        db: fakeDb,
        isV2Enabled: () => false,
        getApiKey: async () => null,
        isLegacyRouteAllowed: async () => true,
      },
    );

    expect(updateCalled).toBe(false);
    expect(res.error).toBe('missing or undecryptable api key');
  });

  test('multi-account reconcile loops primary + secondary_drain routes and scopes refreshOpenSubscriptions by ownership_id', async () => {
    const dialect = new PgDialect();
    const staleQueries: Array<{ sql: string; params: unknown[] }> = [];
    const retrievedByKey: Record<string, string[]> = { sk_acc_a: [], sk_acc_b: [] };
    const subsInDb = [
      { id: 'sub_from_acc_a', ownershipId: 101, status: 'active' },
      { id: 'sub_from_acc_b', ownershipId: 202, status: 'active' },
    ];
    const upsertedOwnerships: Array<{ subId: string; ownershipId: number | null }> = [];
    const detachedSubs: string[] = [];

    const makeRoute = (ownershipId: number, apiKey: string, role: 'primary' | 'secondary_drain') =>
      ({
        source: 'managed',
        role,
        siteId: 55,
        orgId: 'org_multi',
        connectionId: ownershipId,
        connectionUid: `conn_${ownershipId}`,
        bindingId: ownershipId,
        bindingUid: `bind_${ownershipId}`,
        ownershipId,
        claimVersion: 1,
        bindingVersion: 1,
        authorizationVersion: 1,
        credentialVersion: 1,
        apiKey,
        webhookSecret: 'whsec_test',
      }) as const;

    const staleUpdatedAt = new Date(Date.now() - 10 * 60_000);
    const extractOwnershipId = (params: unknown[]) =>
      params.includes(101) ? 101 : params.includes(202) ? 202 : null;

    const makeTx = () => ({
      execute: async (query: any) => {
        const rendered = dialect.sqlToQuery(query);
        if (rendered.sql.includes('FROM sites')) {
          return [{ id: 55, stripe_secret_key: null, stripe_secret_key_credential_version: 1 }];
        }
        if (rendered.sql.includes('current_active_ownerships')) {
          return [{ ownership_id: 101 }, { ownership_id: 202 }];
        }
        if (rendered.sql.includes('orphan_count')) {
          return [{ orphan_count: 0 }];
        }
        return [{ updated_at: staleUpdatedAt }];
      },
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            innerJoin: () => ({
              innerJoin: () => ({
                where: () => ({
                  for: () => ({
                    limit: async () => [
                      {
                        ownershipStatus: 'claimed',
                        currentClaimVersion: 1,
                        generationStatus: 'active',
                        bindingStatus: 'active',
                        mappingStatus: 'active',
                      },
                    ],
                  }),
                }),
              }),
            }),
          }),
        }),
      }),
      insert: () => ({
        values: (vals: Record<string, unknown>) => ({
          onConflictDoUpdate: async () => {
            if (typeof vals.stripeSubscriptionId === 'string') {
              upsertedOwnerships.push({
                subId: vals.stripeSubscriptionId,
                ownershipId: (vals.ownershipId as number | null | undefined) ?? null,
              });
            }
            return [];
          },
        }),
      }),
      update: () => ({
        set: (vals: Record<string, unknown>) => ({
          where: async (whereExpr: any) => {
            if (vals.status === 'detached') {
              const p = dialect.sqlToQuery(whereExpr).params.find((x) => typeof x === 'string');
              if (typeof p === 'string') detachedSubs.push(p);
            }
            return [];
          },
        }),
      }),
    });

    const fakeDb = {
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            where: async () => [],
          }),
          where: async (whereExpr: any) => {
            const rendered = dialect.sqlToQuery(whereExpr);
            staleQueries.push(rendered);
            const targetOwnership = extractOwnershipId(rendered.params);
            return subsInDb
              .filter((row) => targetOwnership === null || row.ownershipId === targetOwnership)
              .map((row) => ({ id: row.id, updatedAt: staleUpdatedAt }));
          },
        }),
      }),
      transaction: async (fn: (tx: any) => Promise<unknown>) => fn(makeTx()),
    } as any;

    const emptyList = () => (async function* () {})() as unknown as Stripe.ApiListPromise<any>;
    const res = await reconcileSite(
      {
        id: 55,
        stripeSecretKey: null,
        stripeLastReconciledAt: null,
      },
      {
        db: fakeDb,
        isV2Enabled: () => true,
        siteStripeContext: {
          siteId: 55,
          orgId: 'org_multi',
          siteDomain: 'multi.example',
          appSlug: 'multi',
          isPrimarySiteForAccount: true,
          sharedSiteIds: [],
        },
        bindingChangedAt: new Date(),
        resolveRuntimeRoutes: async () => [
          makeRoute(101, 'sk_acc_a', 'primary'),
          makeRoute(202, 'sk_acc_b', 'secondary_drain'),
        ],
        createStripe: (key) =>
          ({
            customers: { list: emptyList },
            subscriptions: {
              list: emptyList,
              retrieve: async (id: string) => {
                retrievedByKey[key]?.push(id);
                return {
                  id,
                  status: 'active',
                  customer: 'cus_1',
                  items: { data: [] },
                  metadata: {},
                  created: Math.floor(Date.now() / 1000),
                  cancel_at_period_end: false,
                } as unknown as Stripe.Subscription;
              },
            },
            invoices: { list: emptyList },
            charges: { list: emptyList },
            refunds: { list: emptyList },
            disputes: { list: emptyList },
          }) as unknown as Stripe,
      },
    );

    expect(res.error).toBeUndefined();
    expect(staleQueries).toHaveLength(2);
    expect(staleQueries[0]?.params).toContain(101);
    expect(staleQueries[1]?.params).toContain(202);
    expect(retrievedByKey.sk_acc_a).toEqual(['sub_from_acc_a']);
    expect(retrievedByKey.sk_acc_b).toEqual(['sub_from_acc_b']);
    expect(detachedSubs).toEqual([]);
    expect(upsertedOwnerships).toEqual([
      { subId: 'sub_from_acc_a', ownershipId: 101 },
      { subId: 'sub_from_acc_b', ownershipId: 202 },
    ]);
  });

  test('reconcileSite aborts orphan retirement and watermark advance if a new active ownership is bound mid-run', async () => {
    const dialect = new PgDialect();
    let orphanUpdateCalled = false;
    let watermarkUpdated = false;

    const makeRoute = (ownershipId: number, apiKey: string) =>
      ({
        source: 'managed',
        role: 'primary',
        siteId: 56,
        orgId: 'org_multi',
        connectionId: ownershipId,
        connectionUid: `conn_${ownershipId}`,
        bindingId: ownershipId,
        bindingUid: `bind_${ownershipId}`,
        ownershipId,
        claimVersion: 1,
        bindingVersion: 1,
        authorizationVersion: 1,
        credentialVersion: 1,
        apiKey,
        webhookSecret: 'whsec_test',
      }) as const;

    const fakeTx = {
      execute: async (query: any) => {
        const rendered = dialect.sqlToQuery(query);
        if (rendered.sql.includes('FROM sites')) {
          return [
            {
              id: 56,
              stripe_secret_key: null,
              stripe_webhook_secret: null,
              stripe_secret_key_credential_version: 1,
            },
          ];
        }
        if (rendered.sql.includes('current_active_ownerships')) {
          // Ownership 202 was bound concurrently after activeRoutes was captured.
          return [{ ownership_id: 101 }, { ownership_id: 202 }];
        }
        if (rendered.sql.includes('UPDATE stripe_subscriptions')) {
          orphanUpdateCalled = true;
          return [];
        }
        return [];
      },
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            innerJoin: () => ({
              innerJoin: () => ({
                where: () => ({
                  for: () => ({
                    limit: async () => [
                      {
                        ownershipStatus: 'claimed',
                        currentClaimVersion: 1,
                        generationStatus: 'active',
                        bindingStatus: 'active',
                        mappingStatus: 'active',
                      },
                    ],
                  }),
                }),
              }),
            }),
          }),
        }),
      }),
      update: () => ({
        set: (vals: Record<string, unknown>) => ({
          where: async () => {
            if ('stripeLastReconciledAt' in vals) {
              watermarkUpdated = true;
            }
            return [];
          },
        }),
      }),
    };

    const fakeDb = {
      select: () => ({
        from: () => ({
          where: async () => [],
        }),
      }),
      transaction: async (fn: (tx: any) => Promise<unknown>) => fn(fakeTx),
    } as any;

    const emptyList = () => (async function* () {})() as unknown as Stripe.ApiListPromise<any>;
    const res = await reconcileSite(
      {
        id: 56,
        stripeSecretKey: null,
        stripeLastReconciledAt: new Date('2026-11-22T00:00:00Z'),
      },
      {
        db: fakeDb,
        isV2Enabled: () => true,
        siteStripeContext: null,
        bindingChangedAt: new Date('2026-11-22T00:00:00Z'),
        resolveRuntimeRoutes: async () => [makeRoute(101, 'sk_acc_a')],
        createStripe: () =>
          ({
            customers: { list: emptyList },
            subscriptions: { list: emptyList, retrieve: async () => ({}) as Stripe.Subscription },
            invoices: { list: emptyList },
            charges: { list: emptyList },
            refunds: { list: emptyList },
            disputes: { list: emptyList },
          }) as unknown as Stripe,
      },
    );

    expect(res.error).toBe('stripe_binding_generation_retired');
    expect(orphanUpdateCalled).toBe(false);
    expect(watermarkUpdated).toBe(false);
  });

  test('defers null-ownership 404 detachment until all active routes resolve and agree it is missing', async () => {
    const dialect = new PgDialect();
    const staleUpdatedAt = new Date(Date.now() - 10 * 60_000);
    const detachedSubs: string[] = [];
    const upsertedOwnerships: Array<{ subId: string; ownershipId: number | null }> = [];
    let liveOwnershipIds = [101, 202];

    const makeRoute = (ownershipId: number, apiKey: string, role: 'primary' | 'secondary_drain') =>
      ({
        source: 'managed',
        role,
        siteId: 57,
        orgId: 'org_multi',
        connectionId: ownershipId,
        connectionUid: `conn_${ownershipId}`,
        bindingId: ownershipId,
        bindingUid: `bind_${ownershipId}`,
        ownershipId,
        claimVersion: 1,
        bindingVersion: 1,
        authorizationVersion: 1,
        credentialVersion: 1,
        apiKey,
        webhookSecret: 'whsec_test',
      }) as const;

    const makeTx = () => ({
      execute: async (query: any) => {
        const rendered = dialect.sqlToQuery(query);
        if (rendered.sql.includes('FROM sites')) {
          return [
            {
              id: 57,
              stripe_secret_key: null,
              stripe_webhook_secret: null,
              stripe_secret_key_credential_version: 1,
            },
          ];
        }
        if (rendered.sql.includes('current_active_ownerships')) {
          return liveOwnershipIds.map((ownership_id) => ({ ownership_id }));
        }
        if (rendered.sql.includes('orphan_count')) {
          return [{ orphan_count: 0 }];
        }
        if (rendered.sql.includes('SELECT updated_at, ownership_id')) {
          return [{ updated_at: staleUpdatedAt, ownership_id: null }];
        }
        return [{ updated_at: staleUpdatedAt }];
      },
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            innerJoin: () => ({
              innerJoin: () => ({
                where: () => ({
                  for: () => ({
                    limit: async () => [
                      {
                        ownershipStatus: 'claimed',
                        currentClaimVersion: 1,
                        generationStatus: 'active',
                        bindingStatus: 'active',
                        mappingStatus: 'active',
                      },
                    ],
                  }),
                }),
              }),
            }),
          }),
        }),
      }),
      insert: () => ({
        values: (vals: Record<string, unknown>) => ({
          onConflictDoUpdate: async () => {
            if (typeof vals.stripeSubscriptionId === 'string') {
              upsertedOwnerships.push({
                subId: vals.stripeSubscriptionId,
                ownershipId: (vals.ownershipId as number | null | undefined) ?? null,
              });
            }
            return [];
          },
        }),
      }),
      update: () => ({
        set: (vals: Record<string, unknown>) => ({
          where: async (whereExpr: any) => {
            if (vals.status === 'detached') {
              const p = dialect.sqlToQuery(whereExpr).params.find((x) => typeof x === 'string');
              if (typeof p === 'string') detachedSubs.push(p);
            }
            return [];
          },
        }),
      }),
    });

    const staleRows = [
      { id: 'sub_null_owned_by_b', ownershipId: null, updatedAt: staleUpdatedAt },
      { id: 'sub_null_missing_all', ownershipId: null, updatedAt: staleUpdatedAt },
    ];
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: async () => staleRows,
        }),
      }),
      transaction: async (fn: (tx: any) => Promise<unknown>) => fn(makeTx()),
    } as any;

    const emptyList = () => (async function* () {})() as unknown as Stripe.ApiListPromise<any>;
    const makeStripe = (key: string) =>
      ({
        customers: { list: emptyList },
        subscriptions: {
          list: emptyList,
          retrieve: async (id: string) => {
            if (key === 'sk_acc_b' && id === 'sub_null_owned_by_b') {
              return {
                id,
                status: 'active',
                customer: 'cus_b',
                items: { data: [] },
                metadata: {},
                created: Math.floor(Date.now() / 1000),
                cancel_at_period_end: false,
              } as unknown as Stripe.Subscription;
            }
            throw Object.assign(new Error('No such subscription'), {
              code: 'resource_missing',
              statusCode: 404,
            });
          },
        },
        invoices: { list: emptyList },
        charges: { list: emptyList },
        refunds: { list: emptyList },
        disputes: { list: emptyList },
      }) as unknown as Stripe;

    const testSiteStripeContext = {
      siteId: 57,
      orgId: 'org_multi',
      siteDomain: 'multi57.example',
      appSlug: 'multi57',
      isPrimarySiteForAccount: true,
      sharedSiteIds: [],
    };

    // 1. Account B skipped (undecryptable): Account A's 404s must NOT detach null-ownership rows.
    const partialRes = await reconcileSite(
      {
        id: 57,
        stripeSecretKey: null,
        stripeLastReconciledAt: null,
      },
      {
        db: fakeDb,
        isV2Enabled: () => true,
        siteStripeContext: testSiteStripeContext,
        bindingChangedAt: new Date(),
        resolveRuntimeRoutes: async () => [makeRoute(101, 'sk_acc_a', 'primary')],
        createStripe: makeStripe,
      },
    );
    expect(partialRes.error).toBe('stripe_binding_generation_retired');
    expect(detachedSubs).toEqual([]);

    // 2. Both routes resolve: A's 404 on `sub_null_owned_by_b` does not detach B's sub, while
    // `sub_null_missing_all` (404 on both A and B) is detached in the final consensus tx.
    liveOwnershipIds = [101, 202];
    const fullRes = await reconcileSite(
      {
        id: 57,
        stripeSecretKey: null,
        stripeLastReconciledAt: null,
      },
      {
        db: fakeDb,
        isV2Enabled: () => true,
        siteStripeContext: testSiteStripeContext,
        bindingChangedAt: new Date(),
        resolveRuntimeRoutes: async () => [
          makeRoute(101, 'sk_acc_a', 'primary'),
          makeRoute(202, 'sk_acc_b', 'secondary_drain'),
        ],
        createStripe: makeStripe,
      },
    );
    expect(fullRes.error).toBeUndefined();
    expect(detachedSubs).toEqual(['sub_null_missing_all']);
    expect(upsertedOwnerships).toEqual([{ subId: 'sub_null_owned_by_b', ownershipId: 202 }]);
  });

  test('isolates per-route Stripe API failures so healthy sibling bindings still reconcile without advancing watermark', async () => {
    const dialect = new PgDialect();
    const savedSubscriptions: Array<{ subId: string; ownershipId: number | null }> = [];
    let watermarkUpdated = false;

    const makeRoute = (ownershipId: number, apiKey: string, role: 'primary' | 'secondary_drain') =>
      ({
        source: 'managed',
        role,
        siteId: 58,
        orgId: 'org_multi',
        connectionId: ownershipId,
        connectionUid: `conn_${ownershipId}`,
        bindingId: ownershipId,
        bindingUid: `bind_${ownershipId}`,
        ownershipId,
        claimVersion: 1,
        bindingVersion: 1,
        authorizationVersion: 1,
        credentialVersion: 1,
        apiKey,
        webhookSecret: 'whsec_test',
      }) as const;

    const fakeTx = {
      execute: async (query: any) => {
        const rendered = dialect.sqlToQuery(query);
        if (rendered.sql.includes('FROM sites')) {
          return [{ id: 58, stripe_secret_key: null, stripe_secret_key_credential_version: 1 }];
        }
        return [];
      },
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            innerJoin: () => ({
              innerJoin: () => ({
                where: () => ({
                  for: () => ({
                    limit: async () => [
                      {
                        ownershipStatus: 'claimed',
                        currentClaimVersion: 1,
                        generationStatus: 'active',
                        bindingStatus: 'active',
                        mappingStatus: 'active',
                      },
                    ],
                  }),
                }),
              }),
            }),
          }),
        }),
      }),
      insert: () => ({
        values: (vals: Record<string, unknown>) => ({
          onConflictDoUpdate: async () => {
            if (typeof vals.stripeSubscriptionId === 'string') {
              savedSubscriptions.push({
                subId: vals.stripeSubscriptionId,
                ownershipId: (vals.ownershipId as number | null | undefined) ?? null,
              });
            }
            return [];
          },
        }),
      }),
      update: () => ({
        set: (vals: Record<string, unknown>) => ({
          where: async () => {
            if ('stripeLastReconciledAt' in vals) {
              watermarkUpdated = true;
            }
            return [];
          },
        }),
      }),
    };

    const fakeDb = {
      select: () => ({
        from: () => ({
          where: async () => [],
        }),
      }),
      transaction: async (fn: (tx: any) => Promise<unknown>) => fn(fakeTx),
    } as any;

    const emptyList = () => (async function* () {})() as unknown as Stripe.ApiListPromise<any>;
    const failingList = () =>
      (async function* () {
        throw new Error('Invalid API Key provided');
      })() as unknown as Stripe.ApiListPromise<any>;
    const healthySubList = () =>
      (async function* () {
        yield {
          id: 'sub_healthy_b',
          status: 'active',
          customer: 'cus_b',
          items: { data: [] },
          metadata: {},
          created: Math.floor(Date.now() / 1000),
          cancel_at_period_end: false,
        };
      })() as unknown as Stripe.ApiListPromise<any>;

    const res = await reconcileSite(
      {
        id: 58,
        stripeSecretKey: null,
        stripeLastReconciledAt: null,
      },
      {
        db: fakeDb,
        isV2Enabled: () => true,
        siteStripeContext: {
          siteId: 58,
          orgId: 'org_multi',
          siteDomain: 'multi58.example',
          appSlug: 'multi58',
          isPrimarySiteForAccount: true,
          sharedSiteIds: [],
        },
        bindingChangedAt: new Date(),
        resolveRuntimeRoutes: async () => [
          makeRoute(101, 'sk_revoked_a', 'primary'),
          makeRoute(202, 'sk_healthy_b', 'secondary_drain'),
        ],
        createStripe: (key) =>
          ({
            customers: { list: key === 'sk_revoked_a' ? failingList : emptyList },
            subscriptions: {
              list: key === 'sk_healthy_b' ? healthySubList : emptyList,
              retrieve: async () => ({}) as Stripe.Subscription,
            },
            invoices: { list: emptyList },
            charges: { list: emptyList },
            refunds: { list: emptyList },
            disputes: { list: emptyList },
          }) as unknown as Stripe,
      },
    );

    expect(res.error).toBe('stripe_reconcile_failed');
    expect(res.pulled.subscriptions).toBe(1);
    expect(savedSubscriptions).toEqual([{ subId: 'sub_healthy_b', ownershipId: 202 }]);
    expect(watermarkUpdated).toBe(false);
  });
});
