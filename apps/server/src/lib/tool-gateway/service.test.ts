import { describe, expect, mock, test } from 'bun:test';
import { getTableName, type Table } from 'drizzle-orm';

mock.module('@/db/client', () => ({ db: {} }));

const {
  computeBilledCents,
  executeManagedTool,
  proxyManagedToolToCloud,
  reconcileStaleToolReservations,
  shouldProxyToolToCloud,
} = await import('@/lib/tool-gateway/service');
const { normalizeAndValidatePublicHostname, resolveSeoLocationAndLanguage } =
  await import('@/lib/tool-gateway/seo-locale');

type CacheRow = {
  orgId: string;
  cacheKey: string;
  toolName: string;
  payloadJson: unknown;
  expiresAt: Date;
};

function makeInMemoryToolDb(
  opts: {
    creditsBalanceCents?: number;
    monthlyOverageCents?: number;
    deductedMonthKey?: string;
    failCacheWrite?: boolean;
  } = {},
) {
  const cache: CacheRow[] = [];
  const ledger: Array<Record<string, unknown>> = [];
  let creditsBalanceCents = opts.creditsBalanceCents ?? 0;
  let monthlyOverageCents = opts.monthlyOverageCents ?? 0;
  let deductedMonthKey = opts.deductedMonthKey ?? new Date().toISOString().slice(0, 7);
  let lastMetadataJson: string | null = null;

  const makeApi = (): any => ({
    execute: async () => [],
    select(cols?: any) {
      let table = '';
      const chain: any = {
        _cols: cols,
        from(t: Table) {
          table = getTableName(t);
          return chain;
        },
        where() {
          return chain;
        },
        for() {
          return chain;
        },
        limit() {
          return chain;
        },
        then(resolve: (rows: unknown[]) => unknown) {
          if (table === 'platform_product_access_grants') {
            return Promise.resolve([]).then(resolve);
          }
          if (table === 'tool_usage_ledger') {
            if (chain._cols && ('rawCostMicros' in chain._cols || 'createdAt' in chain._cols)) {
              return Promise.resolve([...ledger]).then(resolve);
            }
            const latest = ledger.length > 0 ? [ledger[ledger.length - 1]] : [];
            return Promise.resolve(latest).then(resolve);
          }
          if (table === 'organization') {
            return Promise.resolve([
              {
                metadata:
                  lastMetadataJson ??
                  JSON.stringify({
                    _arcops_billing: {
                      creditsBalanceCents,
                      deductedMonthKey,
                      deductedMonthlyOverageCents: monthlyOverageCents,
                    },
                  }),
              },
            ]).then(resolve);
          }
          return Promise.resolve([]).then(resolve);
        },
      };
      return chain;
    },
    insert(t: Table) {
      const table = getTableName(t);
      return {
        values(val: any) {
          if (table === 'tool_usage_ledger') {
            ledger.push({ ...val });
            return Promise.resolve([]);
          }
          if (table === 'tool_cache_entries') {
            return {
              onConflictDoUpdate() {
                if (opts.failCacheWrite) {
                  return Promise.reject(new Error('cache_write_failed'));
                }
                const idx = cache.findIndex(
                  (c) => c.orgId === val.orgId && c.cacheKey === val.cacheKey,
                );
                if (idx >= 0) cache[idx] = { ...val };
                else cache.push({ ...val });
                return Promise.resolve([]);
              },
            };
          }
          return Promise.resolve([]);
        },
      };
    },
    update(t: Table) {
      const table = getTableName(t);
      return {
        set(patch: any) {
          return {
            where() {
              if (table === 'tool_usage_ledger' && ledger.length > 0) {
                Object.assign(ledger[ledger.length - 1]!, patch);
              }
              if (table === 'organization' && typeof patch.metadata === 'string') {
                lastMetadataJson = patch.metadata;
                const parsed = JSON.parse(patch.metadata);
                creditsBalanceCents = parsed._arcops_billing.creditsBalanceCents;
                deductedMonthKey = parsed._arcops_billing.deductedMonthKey ?? deductedMonthKey;
                monthlyOverageCents = parsed._arcops_billing.deductedMonthlyOverageCents ?? 0;
              }
              return Promise.resolve([]);
            },
          };
        },
      };
    },
    transaction: async (fn: (tx: any) => Promise<unknown>) => fn(makeApi()),
  });

  // Override select for tool_cache_entries with explicit orgId+cacheKey matching
  const base = makeApi();
  return {
    cache,
    ledger,
    getCredits: () => creditsBalanceCents,
    db: {
      ...base,
      select() {
        let table = '';
        const chain: any = {
          from(t: Table) {
            table = getTableName(t);
            return chain;
          },
          where(cond: any) {
            chain._cond = cond;
            return chain;
          },
          for() {
            return chain;
          },
          limit() {
            return chain;
          },
          then(resolve: (rows: unknown[]) => unknown) {
            if (table === 'tool_cache_entries') {
              // Return all non-expired entries when testing cache; specific org scoping tested via cacheKey+org helper
              return Promise.resolve(chain._rows ?? []).then(resolve);
            }
            return base
              .select()
              .from({ [Symbol.for('drizzle:Name')]: table } as any)
              .then(resolve);
          },
        };
        return chain;
      },
    } as any,
  };
}

describe('tool-gateway helpers & pricing', () => {
  test('computeBilledCents enforces 2.5x markup and >=1 cent floor', () => {
    expect(computeBilledCents(0.05, 2.5)).toBe(13); // 0.125 USD -> ceil(12.5) = 13 cents
    expect(computeBilledCents(0.001, 2.5)).toBe(1); // floor 1 cent
    expect(computeBilledCents(0.2, 2.5)).toBe(50);
  });

  test('normalizeAndValidatePublicHostname accepts valid public domains and rejects SSRF targets', () => {
    expect(normalizeAndValidatePublicHostname('Example.COM')).toBe('example.com');
    expect(normalizeAndValidatePublicHostname('sub.partner.example.com')).toBe(
      'sub.partner.example.com',
    );
    expect(normalizeAndValidatePublicHostname('localhost')).toBeNull();
    expect(normalizeAndValidatePublicHostname('127.0.0.1')).toBeNull();
    expect(normalizeAndValidatePublicHostname('169.254.169.254')).toBeNull();
    expect(normalizeAndValidatePublicHostname('svc.internal')).toBeNull();
    expect(normalizeAndValidatePublicHostname('foo.com/bar')).toBeNull();
    expect(normalizeAndValidatePublicHostname('foo..bar.com')).toBeNull();
    expect(normalizeAndValidatePublicHostname('foo bar.com')).toBeNull();
  });

  test('resolveSeoLocationAndLanguage maps codes and passes full names through', () => {
    expect(resolveSeoLocationAndLanguage('US', 'en')).toEqual({
      locationName: 'United States',
      languageName: 'English',
    });
    expect(resolveSeoLocationAndLanguage('br', 'pt-BR')).toEqual({
      locationName: 'Brazil',
      languageName: 'Portuguese',
    });
    expect(resolveSeoLocationAndLanguage('Singapore', 'English')).toEqual({
      locationName: 'Singapore',
      languageName: 'English',
    });
  });

  test('shouldProxyToolToCloud activates only on self-hosted with ARCOPS_TOOL_KEY and no local DataForSEO', () => {
    expect(
      shouldProxyToolToCloud({
        ARCOPS_SELF_HOSTED: '1',
        ARCOPS_TOOL_KEY: 'arcops_test_key',
      }),
    ).toBe(true);
    expect(
      shouldProxyToolToCloud({
        ARCOPS_SELF_HOSTED: '1',
        ARCOPS_TOOL_KEY: 'arcops_test_key',
        DATAFORSEO_ENABLED: '1',
        DATAFORSEO_GATEWAY: 'monid',
        MONID_API_KEY: 'monid_local',
      }),
    ).toBe(false);
    expect(
      shouldProxyToolToCloud({
        ARCOPS_SELF_HOSTED: '0',
        ARCOPS_TOOL_KEY: 'arcops_test_key',
      }),
    ).toBe(false);
  });

  test('proxyManagedToolToCloud rejects SSRF URLs and posts to arcops.cc with bearer key', async () => {
    await expect(
      proxyManagedToolToCloud({
        toolName: 'seo.keywords',
        domain: 'example.com',
        env: {
          ARCOPS_TOOL_KEY: 'arcops_tool_secret',
          ARCOPS_TOOL_URL: 'https://169.254.169.254',
        },
        fetchImpl: async () => new Response('{}'),
      }),
    ).rejects.toThrow();

    let capturedUrl = '';
    let capturedAuth = '';
    const proxied = await proxyManagedToolToCloud<{ ok: boolean }>({
      toolName: 'seo.keywords',
      domain: 'example.com',
      params: { seeds: ['ai video'] },
      env: {
        ARCOPS_TOOL_KEY: 'arcops_tool_secret',
        ARCOPS_TOOL_URL: 'https://arcops.cc',
      },
      lookup: async () => [{ address: '1.2.3.4', family: 4 }],
      fetchImpl: async (url, init) => {
        capturedUrl = String(url);
        capturedAuth = String((init?.headers as Record<string, string>)?.authorization ?? '');
        return new Response(
          JSON.stringify({
            data: { ok: true },
            usage: {
              usage_uid: 'tuse_1',
              billing_mode: 'included_quota',
              cache_hit: false,
              raw_cost_micros: 42000,
              billed_cents: 0,
            },
          }),
          { status: 200 },
        );
      },
    });
    expect(capturedUrl).toBe('https://arcops.cc/api/managed-tools/execute');
    expect(capturedAuth).toBe('Bearer arcops_tool_secret');
    expect(proxied.data).toEqual({ ok: true });
    expect(proxied.actualRawCostUsd).toBe(0.042);
  });

  test('executeManagedTool records byok on self-hosted and settles actualRawCostUsd', async () => {
    const mockDb = makeInMemoryToolDb();
    const res = await executeManagedTool(
      {
        orgId: 'org_self',
        siteId: 1,
        actorType: 'human',
        toolName: 'seo.keywords',
        provider: 'monid:dataforseo',
        cacheKey: 'k1',
        cacheTtlSeconds: 600,
        estimatedRawCostUsd: 0.05,
        run: async () => ({ data: { rows: ['a'] }, actualRawCostUsd: 0.032 }),
      },
      {
        db: mockDb.db,
        isSelfHostedFn: () => true,
      },
    );

    expect(res.data).toEqual({ rows: ['a'] });
    expect(res.usage.billing_mode).toBe('byok');
    expect(res.usage.billed_cents).toBe(0);
    expect(res.usage.raw_cost_micros).toBe(32_000);
    expect(mockDb.ledger[0]).toMatchObject({
      status: 'succeeded',
      billingMode: 'byok',
      rawCostMicros: 32_000,
      billedCents: 0,
    });
  });

  test('executeManagedTool deducts 2.5x markup credits on cloud overage and refunds on failure', async () => {
    const mockDb = makeInMemoryToolDb({ creditsBalanceCents: 100 });
    const overageUsage = {
      plan_tier: 'pro' as const,
      plan_name: 'Ultra' as const,
      plan_price_monthly_cents: 9900,
      product_limit: 5,
      products_used: 1,
      weekly_used_percent: 100,
      weekly_spent_usd: 30,
      weekly_limit_usd: 30,
      resets_in_days: 3,
      resets_at: '2026-12-14T00:00:00.000Z',
      credits_remaining_cents: 100,
      monthly_additional_usage_cents: 0,
      monthly_additional_limit_cents: null,
      auto_top_up: { enabled: false, threshold_cents: 500, amount_cents: 2000 },
    };

    const okRes = await executeManagedTool(
      {
        orgId: 'org_cloud',
        siteId: 1,
        actorType: 'api_token',
        toolName: 'seo.keywords',
        provider: 'monid:dataforseo',
        cacheKey: 'k_ok',
        cacheTtlSeconds: 600,
        estimatedRawCostUsd: 0.05, // 13 cents reserved
        run: async () => ({ data: { rows: [] }, actualRawCostUsd: 0.04 }), // 10 cents settled
      },
      {
        db: mockDb.db,
        isSelfHostedFn: () => false,
        complimentaryOrgIdsEnv: '',
        assertCapabilityFn: async () => ({ allowed: true, usage: overageUsage }),
      },
    );
    expect(okRes.usage.billing_mode).toBe('credit_charged');
    expect(okRes.usage.billed_cents).toBe(10);
    expect(mockDb.getCredits()).toBe(90);

    await expect(
      executeManagedTool(
        {
          orgId: 'org_cloud',
          siteId: 1,
          actorType: 'api_token',
          toolName: 'seo.serp',
          provider: 'monid:dataforseo',
          cacheKey: 'k_fail',
          cacheTtlSeconds: 600,
          estimatedRawCostUsd: 0.1, // 25 cents reserved
          run: async () => {
            throw new Error('provider_down');
          },
        },
        {
          db: mockDb.db,
          isSelfHostedFn: () => false,
          complimentaryOrgIdsEnv: '',
          assertCapabilityFn: async () => ({ allowed: true, usage: overageUsage }),
        },
      ),
    ).rejects.toThrow('provider_down');

    expect(mockDb.getCredits()).toBe(90); // full 25 cents refunded
    expect(mockDb.ledger[1]).toMatchObject({ status: 'refunded' });

    // Zero-cost run (e.g. downstream cache hit) refunds reservation and bills 0 cents.
    expect(computeBilledCents(0)).toBe(0);
    const zeroRes = await executeManagedTool(
      {
        orgId: 'org_cloud',
        siteId: 1,
        actorType: 'human',
        toolName: 'authority.refresh',
        provider: 'monid:dataforseo',
        cacheKey: 'k_zero',
        cacheTtlSeconds: 600,
        estimatedRawCostUsd: 0.2, // 50 cents reserved
        run: async () => ({ data: { cached: true }, actualRawCostUsd: 0 }),
      },
      {
        db: mockDb.db,
        isSelfHostedFn: () => false,
        complimentaryOrgIdsEnv: '',
        assertCapabilityFn: async () => ({ allowed: true, usage: overageUsage }),
      },
    );
    expect(zeroRes.usage.billed_cents).toBe(0);
    expect(mockDb.getCredits()).toBe(90);
  });

  test('executeManagedTool ignores site-scoped complimentary grants when siteId is null', async () => {
    const mockDb = makeInMemoryToolDb({ creditsBalanceCents: 100 });
    const origSelect = mockDb.db.select.bind(mockDb.db);
    let capturedGrantFilters = 0;
    mockDb.db.select = () => {
      const chain = origSelect();
      const origFrom = chain.from.bind(chain);
      chain.from = (t: Table) => {
        const res = origFrom(t);
        if (getTableName(t) === 'platform_product_access_grants') {
          capturedGrantFilters += 1;
        }
        return res;
      };
      return chain;
    };

    const overageUsage = {
      plan_tier: 'pro' as const,
      plan_name: 'Ultra' as const,
      plan_price_monthly_cents: 9900,
      product_limit: 5,
      products_used: 1,
      weekly_used_percent: 100,
      weekly_spent_usd: 30,
      weekly_limit_usd: 30,
      resets_in_days: 3,
      resets_at: '2026-12-14T00:00:00.000Z',
      credits_remaining_cents: 100,
      monthly_additional_usage_cents: 0,
      monthly_additional_limit_cents: null,
      auto_top_up: { enabled: false, threshold_cents: 500, amount_cents: 2000 },
    };

    const out = await executeManagedTool(
      {
        orgId: 'org_cloud',
        siteId: null,
        actorType: 'human',
        toolName: 'seo.keywords',
        provider: 'monid:dataforseo',
        cacheKey: 'k_unregistered_domain',
        cacheTtlSeconds: 600,
        estimatedRawCostUsd: 0.04,
        run: async () => ({ data: { ok: true }, actualRawCostUsd: 0.04 }),
      },
      {
        db: mockDb.db,
        isSelfHostedFn: () => false,
        complimentaryOrgIdsEnv: '',
        assertCapabilityFn: async () => ({ allowed: true, usage: overageUsage }),
      },
    );

    expect(capturedGrantFilters).toBe(0);
    expect(out.usage.billing_mode).toBe('credit_charged');
    expect(out.usage.billed_cents).toBe(10);
  });

  test('executeManagedTool clamps reported billed_cents to actual collectible overage and ignores post-settle cache failures', async () => {
    const mockDb = makeInMemoryToolDb({ creditsBalanceCents: 15, failCacheWrite: true });
    const cappedUsage = {
      plan_tier: 'pro' as const,
      plan_name: 'Ultra' as const,
      plan_price_monthly_cents: 9900,
      product_limit: 5,
      products_used: 1,
      weekly_used_percent: 100,
      weekly_spent_usd: 30,
      weekly_limit_usd: 30,
      resets_in_days: 3,
      resets_at: '2026-12-14T00:00:00.000Z',
      credits_remaining_cents: 15,
      monthly_additional_usage_cents: 0,
      monthly_additional_limit_cents: 15,
      auto_top_up: { enabled: false, threshold_cents: 500, amount_cents: 2000 },
    };

    const res = await executeManagedTool(
      {
        orgId: 'org_cloud',
        siteId: 1,
        actorType: 'human',
        toolName: 'seo.serp',
        provider: 'monid:dataforseo',
        cacheKey: 'k_cap_and_cache_fail',
        cacheTtlSeconds: 600,
        estimatedRawCostUsd: 0.05, // 13 cents reserved
        run: async () => ({ data: { items: [1] }, actualRawCostUsd: 0.08 }), // target 20 cents, only 2 extra collectible (cap 15)
      },
      {
        db: mockDb.db,
        isSelfHostedFn: () => false,
        complimentaryOrgIdsEnv: '',
        assertCapabilityFn: async () => ({ allowed: true, usage: cappedUsage }),
      },
    );

    expect(mockDb.getCredits()).toBe(0);
    expect(res.usage.billed_cents).toBe(15);
    expect(mockDb.ledger[0]).toMatchObject({ status: 'succeeded', billedCents: 15 });
  });

  test('executeManagedTool counts in-flight reserved included_quota spend inside reserve lock to block quota overflow', async () => {
    const mockDb = makeInMemoryToolDb({ creditsBalanceCents: 0 });
    mockDb.ledger.push({
      usageUid: 'tuse_inflight',
      orgId: 'org_cloud',
      billingMode: 'included_quota',
      status: 'reserved',
      rawCostMicros: 200_000, // $0.20 raw -> $0.50 retail @ 2.5x
      completedAt: null,
    });

    const nearLimitUsage = {
      plan_tier: 'pro' as const,
      plan_name: 'Ultra' as const,
      plan_price_monthly_cents: 9900,
      product_limit: 5,
      products_used: 1,
      weekly_used_percent: 99,
      weekly_spent_usd: 29.8,
      weekly_limit_usd: 30,
      resets_in_days: 3,
      resets_at: '2026-12-14T00:00:00.000Z',
      credits_remaining_cents: 0,
      monthly_additional_usage_cents: 0,
      monthly_additional_limit_cents: null,
      auto_top_up: { enabled: false, threshold_cents: 500, amount_cents: 2000 },
    };

    await expect(
      executeManagedTool(
        {
          orgId: 'org_cloud',
          siteId: 1,
          actorType: 'human',
          toolName: 'seo.serp',
          provider: 'monid:dataforseo',
          cacheKey: 'k_overflow',
          cacheTtlSeconds: 600,
          estimatedRawCostUsd: 0.2,
          run: async () => ({ items: [] }),
        },
        {
          db: mockDb.db,
          isSelfHostedFn: () => false,
          complimentaryOrgIdsEnv: '',
          assertCapabilityFn: async () => ({ allowed: true, usage: nearLimitUsage }),
        },
      ),
    ).rejects.toMatchObject({ code: 'quota_exhausted', httpStatus: 402 });
  });

  test('executeManagedTool routes estimated crossing over weekly_limit_usd onto credit_charged and respects monthly_additional_limit_cents=0', async () => {
    const mockDb = makeInMemoryToolDb({ creditsBalanceCents: 500 });
    const zeroLimitUsage = {
      plan_tier: 'pro' as const,
      plan_name: 'Ultra' as const,
      plan_price_monthly_cents: 9900,
      product_limit: 5,
      products_used: 1,
      weekly_used_percent: 99,
      weekly_spent_usd: 29.8,
      weekly_limit_usd: 30,
      resets_in_days: 3,
      resets_at: '2026-12-14T00:00:00.000Z',
      credits_remaining_cents: 500,
      monthly_additional_usage_cents: 0,
      monthly_additional_limit_cents: 0,
      auto_top_up: { enabled: false, threshold_cents: 500, amount_cents: 2000 },
    };

    await expect(
      executeManagedTool(
        {
          orgId: 'org_cloud',
          siteId: 1,
          actorType: 'human',
          toolName: 'seo.serp',
          provider: 'monid:dataforseo',
          cacheKey: 'k_cross_monthly_zero',
          cacheTtlSeconds: 600,
          estimatedRawCostUsd: 0.2, // $0.50 retail + $29.80 > $30.00 -> credit_charged -> blocked by monthly_additional_limit_cents=0
          run: async () => ({ items: [] }),
        },
        {
          db: mockDb.db,
          isSelfHostedFn: () => false,
          complimentaryOrgIdsEnv: '',
          assertCapabilityFn: async () => ({ allowed: true, usage: zeroLimitUsage }),
        },
      ),
    ).rejects.toMatchObject({ code: 'quota_exhausted', httpStatus: 402 });
    expect(mockDb.getCredits()).toBe(500);
  });

  test('executeManagedTool does not double-count concurrent succeeded included_quota rows when nonToolWeeklySpentUsd is provided', async () => {
    const mockDb = makeInMemoryToolDb({ creditsBalanceCents: 0 });
    // Simulate a tool call that succeeded concurrently before or during capability check ($10 retail).
    mockDb.ledger.push({
      usageUid: 'tuse_concurrent_ok',
      orgId: 'org_cloud',
      billingMode: 'included_quota',
      status: 'succeeded',
      rawCostMicros: 4_000_000, // $4 raw -> $10 retail @ 2.5x
      completedAt: new Date(),
    });

    const usageWithConcurrentCompletion = {
      plan_tier: 'pro' as const,
      plan_name: 'Ultra' as const,
      plan_price_monthly_cents: 9900,
      product_limit: 5,
      products_used: 1,
      weekly_used_percent: 50,
      weekly_spent_usd: 15, // $5 non-tool + $10 tool above
      weekly_limit_usd: 30,
      resets_in_days: 3,
      resets_at: '2026-12-14T00:00:00.000Z',
      credits_remaining_cents: 0,
      monthly_additional_usage_cents: 0,
      monthly_additional_limit_cents: null,
      auto_top_up: { enabled: false, threshold_cents: 500, amount_cents: 2000 },
    };

    // With nonToolWeeklySpentUsd = 5, total inside tx = 5 + 10 = 15 (+ 2.50 = 17.50 <= 30) -> included_quota!
    // Old double-count code would have computed 15 + 10 + 2.50 = 27.50 (or >= 30 with larger calls) -> 402.
    const res = await executeManagedTool(
      {
        orgId: 'org_cloud',
        siteId: 1,
        actorType: 'human',
        toolName: 'seo.keywords',
        provider: 'monid:dataforseo',
        cacheKey: 'k_no_double_count',
        cacheTtlSeconds: 600,
        estimatedRawCostUsd: 4.5, // $11.25 retail: 15 + 11.25 = 26.25 <= 30 (double-count would see 25 + 11.25 = 36.25 > 30 -> 402!)
        run: async () => ({ data: { rows: [] }, actualRawCostUsd: 4.5 }),
      },
      {
        db: mockDb.db,
        isSelfHostedFn: () => false,
        complimentaryOrgIdsEnv: '',
        assertCapabilityFn: async () => ({
          allowed: true,
          usage: usageWithConcurrentCompletion,
          nonToolWeeklySpentUsd: 5,
        }),
      },
    );

    expect(res.usage.billing_mode).toBe('included_quota');
    expect(res.usage.billed_cents).toBe(0);
  });

  test('executeManagedTool refund from an older month does not clobber a newer month overage ledger', async () => {
    const mockDb = makeInMemoryToolDb({
      creditsBalanceCents: 100,
      deductedMonthKey: '2026-12',
      monthlyOverageCents: 20,
    });
    const overageUsage = {
      plan_tier: 'pro' as const,
      plan_name: 'Ultra' as const,
      plan_price_monthly_cents: 9900,
      product_limit: 5,
      products_used: 1,
      weekly_used_percent: 100,
      weekly_spent_usd: 30,
      weekly_limit_usd: 30,
      resets_in_days: 3,
      resets_at: '2027-01-04T00:00:00.000Z',
      credits_remaining_cents: 100,
      monthly_additional_usage_cents: 20,
      monthly_additional_limit_cents: 500,
      auto_top_up: { enabled: false, threshold_cents: 500, amount_cents: 2000 },
    };

    await expect(
      executeManagedTool(
        {
          orgId: 'org_cloud',
          siteId: 1,
          actorType: 'human',
          toolName: 'seo.serp',
          provider: 'monid:dataforseo',
          cacheKey: 'k_month_roll',
          cacheTtlSeconds: 600,
          estimatedRawCostUsd: 0.1, // 25 cents reserved in 2026-12
          run: async () => {
            // Simulate a newer month charge having rolled deductedMonthKey forward before this old call failed
            await mockDb.db
              .update({ [Symbol.for('drizzle:Name')]: 'organization' } as any)
              .set({
                metadata: JSON.stringify({
                  _arcops_billing: {
                    creditsBalanceCents: 55,
                    deductedMonthKey: '2027-01',
                    deductedMonthlyOverageCents: 20,
                  },
                }),
              })
              .where({} as any);
            throw new Error('late_december_failure');
          },
        },
        {
          db: mockDb.db,
          now: new Date('2026-12-31T23:59:59.000Z'),
          isSelfHostedFn: () => false,
          complimentaryOrgIdsEnv: '',
          assertCapabilityFn: async () => ({ allowed: true, usage: overageUsage }),
        },
      ),
    ).rejects.toThrow('late_december_failure');

    const [orgRow] = await mockDb.db
      .select()
      .from({ [Symbol.for('drizzle:Name')]: 'organization' } as any);
    const billing = JSON.parse(orgRow.metadata)._arcops_billing;
    expect(billing.creditsBalanceCents).toBe(80);
    expect(billing.deductedMonthKey).toBe('2027-01');
    expect(billing.deductedMonthlyOverageCents).toBe(20);
  });

  test('executeManagedTool extra-charge settlement from an older month preserves newer month overage cap and enforces per-month caps', async () => {
    const mockDb = makeInMemoryToolDb({
      creditsBalanceCents: 300,
      deductedMonthKey: '2026-11',
      monthlyOverageCents: 0,
    });
    const overageNov = {
      plan_tier: 'pro' as const,
      plan_name: 'Ultra' as const,
      plan_price_monthly_cents: 9900,
      product_limit: 5,
      products_used: 1,
      weekly_used_percent: 100,
      weekly_spent_usd: 30,
      weekly_limit_usd: 30,
      resets_in_days: 3,
      resets_at: '2026-12-07T00:00:00.000Z',
      credits_remaining_cents: 300,
      monthly_additional_usage_cents: 0,
      monthly_additional_limit_cents: 100,
      auto_top_up: { enabled: false, threshold_cents: 500, amount_cents: 2000 },
    };

    const res = await executeManagedTool(
      {
        orgId: 'org_cloud',
        siteId: 1,
        actorType: 'human',
        toolName: 'seo.serp',
        provider: 'monid:dataforseo',
        cacheKey: 'k_nov_extra_charge',
        cacheTtlSeconds: 600,
        estimatedRawCostUsd: 0.2, // 50 cents reserved in 2026-11
        run: async () => {
          // Simulate a 2026-12 call hitting the full 100c cap before the 2026-11 call settles +10c
          await mockDb.db
            .update({ [Symbol.for('drizzle:Name')]: 'organization' } as any)
            .set({
              metadata: JSON.stringify({
                _arcops_billing: {
                  creditsBalanceCents: 150,
                  deductedMonthKey: '2026-12',
                  deductedMonthlyOverageCents: 100,
                  deductedByMonth: { '2026-11': 50, '2026-12': 100 },
                },
              }),
            })
            .where({} as any);
          return { data: { ok: true }, actualRawCostUsd: 0.24 }; // 60 cents -> +10c extra in 2026-11
        },
      },
      {
        db: mockDb.db,
        now: new Date('2026-11-30T23:59:59.000Z'),
        isSelfHostedFn: () => false,
        complimentaryOrgIdsEnv: '',
        assertCapabilityFn: async () => ({ allowed: true, usage: overageNov }),
      },
    );

    expect(res.usage.billed_cents).toBe(60);
    const [orgRow] = await mockDb.db
      .select()
      .from({ [Symbol.for('drizzle:Name')]: 'organization' } as any);
    const billing = JSON.parse(orgRow.metadata)._arcops_billing;
    expect(billing.creditsBalanceCents).toBe(140);
    expect(billing.deductedMonthKey).toBe('2026-12');
    expect(billing.deductedMonthlyOverageCents).toBe(100);
    expect(billing.deductedByMonth['2026-11']).toBe(60);
    expect(billing.deductedByMonth['2026-12']).toBe(100);
  });

  test('reconcileStaleToolReservations refunds expired credit_charged reservations once and skips non-stale/finalized rows', async () => {
    const now = new Date('2026-12-10T12:00:00.000Z');
    const mockDb = makeInMemoryToolDb({
      creditsBalanceCents: 70,
      deductedMonthKey: '2026-12',
      monthlyOverageCents: 30,
    });
    mockDb.ledger.push({
      id: 1,
      usageUid: 'tuse_stale_crash',
      orgId: 'org_cloud',
      billingMode: 'credit_charged',
      billedCents: 30,
      status: 'reserved',
      createdAt: new Date(now.getTime() - 15 * 60 * 1000),
    });

    const first = await reconcileStaleToolReservations(mockDb.db, { orgId: 'org_cloud', now });
    expect(first).toEqual({ reconciled: 1, refundedCents: 30 });
    expect(mockDb.getCredits()).toBe(100);
    expect(mockDb.ledger[0]).toMatchObject({ status: 'refunded', billedCents: 0 });

    // Re-running reconciliation is idempotent (no double refund)
    const second = await reconcileStaleToolReservations(mockDb.db, { orgId: 'org_cloud', now });
    expect(second).toEqual({ reconciled: 0, refundedCents: 0 });
    expect(mockDb.getCredits()).toBe(100);
  });

  test('executeManagedTool reconciles stale scalar-only overage metadata via readMonthlyOverageMap', async () => {
    const mockDb = makeInMemoryToolDb({ creditsBalanceCents: 200 });
    await mockDb.db
      .update({ [Symbol.for('drizzle:Name')]: 'organization' } as any)
      .set({
        metadata: JSON.stringify({
          _arcops_billing: {
            creditsBalanceCents: 200,
            deductedMonthKey: '2026-12',
            deductedMonthlyOverageCents: 70, // scalar updated by weekly overage path
            deductedByMonth: { '2026-12': 40 }, // stale bucket
          },
        }),
      })
      .where({} as any);

    const overageDec = {
      plan_tier: 'pro' as const,
      plan_name: 'Ultra' as const,
      plan_price_monthly_cents: 9900,
      product_limit: 5,
      products_used: 1,
      weekly_used_percent: 100,
      weekly_spent_usd: 30,
      weekly_limit_usd: 30,
      resets_in_days: 3,
      resets_at: '2026-12-14T00:00:00.000Z',
      credits_remaining_cents: 200,
      monthly_additional_usage_cents: 70,
      monthly_additional_limit_cents: 100,
      auto_top_up: { enabled: false, threshold_cents: 500, amount_cents: 2000 },
    };

    // Trying to reserve 40 cents ($0.16 raw) with only 30 cents remaining (100 - 70) must be blocked!
    await expect(
      executeManagedTool(
        {
          orgId: 'org_cloud',
          siteId: 1,
          actorType: 'human',
          toolName: 'seo.serp',
          provider: 'monid:dataforseo',
          cacheKey: 'k_scalar_reconcile',
          cacheTtlSeconds: 600,
          estimatedRawCostUsd: 0.16, // 40 cents > 30 remaining
          run: async () => ({ items: [] }),
        },
        {
          db: mockDb.db,
          now: new Date('2026-12-10T12:00:00.000Z'),
          isSelfHostedFn: () => false,
          complimentaryOrgIdsEnv: '',
          assertCapabilityFn: async () => ({ allowed: true, usage: overageDec }),
        },
      ),
    ).rejects.toMatchObject({ code: 'quota_exhausted', httpStatus: 402 });
    expect(mockDb.getCredits()).toBe(200);
  });

  test('executeManagedTool enforces live row-locked monthlyAdditionalLimitCents over stale capability limit', async () => {
    const mockDb = makeInMemoryToolDb({ creditsBalanceCents: 200 });
    await mockDb.db
      .update({ [Symbol.for('drizzle:Name')]: 'organization' } as any)
      .set({
        metadata: JSON.stringify({
          _arcops_billing: {
            creditsBalanceCents: 200,
            monthlyAdditionalLimitCents: 0, // admin lowered live limit to 0
            deductedMonthKey: '2026-12',
            deductedMonthlyOverageCents: 0,
          },
        }),
      })
      .where({} as any);

    const staleHighLimit = {
      plan_tier: 'pro' as const,
      plan_name: 'Ultra' as const,
      plan_price_monthly_cents: 9900,
      product_limit: 5,
      products_used: 1,
      weekly_used_percent: 100,
      weekly_spent_usd: 30,
      weekly_limit_usd: 30,
      resets_in_days: 3,
      resets_at: '2026-12-14T00:00:00.000Z',
      credits_remaining_cents: 200,
      monthly_additional_usage_cents: 0,
      monthly_additional_limit_cents: 500, // stale pre-lock limit
      auto_top_up: { enabled: false, threshold_cents: 500, amount_cents: 2000 },
    };

    await expect(
      executeManagedTool(
        {
          orgId: 'org_cloud',
          siteId: 1,
          actorType: 'human',
          toolName: 'seo.serp',
          provider: 'monid:dataforseo',
          cacheKey: 'k_live_limit_lowered',
          cacheTtlSeconds: 600,
          estimatedRawCostUsd: 0.04,
          run: async () => ({ items: [] }),
        },
        {
          db: mockDb.db,
          now: new Date('2026-12-10T12:00:00.000Z'),
          isSelfHostedFn: () => false,
          complimentaryOrgIdsEnv: '',
          assertCapabilityFn: async () => ({ allowed: true, usage: staleHighLimit }),
        },
      ),
    ).rejects.toMatchObject({ code: 'quota_exhausted', httpStatus: 402 });
    expect(mockDb.getCredits()).toBe(200);
  });

  test('computeBilledCents avoids float overshoot and included_quota reserves upper bound and settles actual cost', async () => {
    expect(computeBilledCents(0.06)).toBe(15);

    const mockDb = makeInMemoryToolDb({ creditsBalanceCents: 200 });
    const { authorityReservedUsd } = await import('@/lib/dataforseo/authority-spend');
    const summaryCap = authorityReservedUsd('summary', 25);

    const tightWeeklyUsage = {
      plan_tier: 'pro' as const,
      plan_name: 'Ultra' as const,
      plan_price_monthly_cents: 9900,
      product_limit: 5,
      products_used: 1,
      weekly_used_percent: 98,
      weekly_spent_usd: 29.5,
      weekly_limit_usd: 30,
      resets_in_days: 3,
      resets_at: '2026-12-14T00:00:00.000Z',
      credits_remaining_cents: 200,
      monthly_additional_usage_cents: 0,
      monthly_additional_limit_cents: 0,
      auto_top_up: { enabled: false, threshold_cents: 500, amount_cents: 2000 },
    };

    let ranProvider = false;
    await expect(
      executeManagedTool(
        {
          orgId: 'org_cloud',
          siteId: 1,
          actorType: 'human',
          toolName: 'authority.summary',
          provider: 'monid:dataforseo',
          cacheKey: 'k_cap_blocked',
          cacheTtlSeconds: 600,
          estimatedRawCostUsd: summaryCap,
          run: async () => {
            ranProvider = true;
            return { data: { ok: true }, actualRawCostUsd: 0.3 };
          },
        },
        {
          db: mockDb.db,
          now: new Date('2026-12-10T12:00:00.000Z'),
          isSelfHostedFn: () => false,
          complimentaryOrgIdsEnv: '',
          assertCapabilityFn: async () => ({ allowed: true, usage: tightWeeklyUsage }),
        },
      ),
    ).rejects.toMatchObject({ code: 'quota_exhausted', httpStatus: 402 });
    expect(ranProvider).toBe(false);

    const roomyUsage = { ...tightWeeklyUsage, weekly_used_percent: 90, weekly_spent_usd: 28 };
    const settled = await executeManagedTool(
      {
        orgId: 'org_cloud',
        siteId: 1,
        actorType: 'human',
        toolName: 'authority.summary',
        provider: 'monid:dataforseo',
        cacheKey: 'k_cap_settled',
        cacheTtlSeconds: 600,
        estimatedRawCostUsd: summaryCap,
        run: async () => ({ data: { ok: true }, actualRawCostUsd: 0.3 }),
      },
      {
        db: mockDb.db,
        now: new Date('2026-12-10T12:00:00.000Z'),
        isSelfHostedFn: () => false,
        complimentaryOrgIdsEnv: '',
        assertCapabilityFn: async () => ({ allowed: true, usage: roomyUsage }),
      },
    );
    expect(settled.usage.billing_mode).toBe('included_quota');
    expect(settled.usage.raw_cost_micros).toBe(300_000);

    // If an included_quota run unexpectedly exceeds weekly headroom, overage splits cleanly without freeing weekly quota.
    const spillDb = makeInMemoryToolDb({
      creditsBalanceCents: 200,
      deductedMonthKey: '2026-12',
      monthlyOverageCents: 0,
    });
    await spillDb.db
      .update({ [Symbol.for('drizzle:Name')]: 'organization' } as any)
      .set({
        metadata: JSON.stringify({
          _arcops_billing: {
            creditsBalanceCents: 200,
            monthlyAdditionalLimitCents: 500,
            deductedMonthKey: '2026-12',
            deductedMonthlyOverageCents: 0,
          },
        }),
      })
      .where({} as any);
    const overageUsage = {
      ...tightWeeklyUsage,
      weekly_spent_usd: 29.4,
      monthly_additional_limit_cents: 500,
    };
    const spilled = await executeManagedTool(
      {
        orgId: 'org_cloud',
        siteId: 1,
        actorType: 'human',
        toolName: 'seo.keywords',
        provider: 'monid:dataforseo',
        cacheKey: 'k_spilled',
        cacheTtlSeconds: 600,
        estimatedRawCostUsd: 0.2,
        run: async () => ({ data: { ok: true }, actualRawCostUsd: 0.3 }),
      },
      {
        db: spillDb.db,
        now: new Date('2026-12-10T12:00:00.000Z'),
        isSelfHostedFn: () => false,
        complimentaryOrgIdsEnv: '',
        assertCapabilityFn: async () => ({
          allowed: true,
          usage: overageUsage,
          nonToolWeeklySpentUsd: 29.4,
        }),
      },
    );
    expect(spilled.usage.billing_mode).toBe('included_quota');
    expect(spilled.usage.raw_cost_micros).toBe(300_000);
    expect(spilled.usage.billed_cents).toBe(15);
    expect(spillDb.getCredits()).toBe(185);

    const includedRow = spillDb.ledger.find((r) => r.usageUid === spilled.usage.usage_uid);
    const overageRow = spillDb.ledger.find((r) => r.usageUid === `${spilled.usage.usage_uid}_ovg`);
    expect(includedRow).toMatchObject({
      billingMode: 'included_quota',
      rawCostMicros: 240_000,
      billedCents: 0,
      status: 'succeeded',
    });
    expect(overageRow).toMatchObject({
      billingMode: 'credit_charged',
      rawCostMicros: 60_000,
      billedCents: 15,
      status: 'succeeded',
    });

    // Next call sees the consumed $0.60 weekly quota even with weekly_used_percent < 100 and spills straight to credit_charged.
    const nextCall = await executeManagedTool(
      {
        orgId: 'org_cloud',
        siteId: 1,
        actorType: 'human',
        toolName: 'seo.serp',
        provider: 'monid:dataforseo',
        cacheKey: 'k_after_spill',
        cacheTtlSeconds: 600,
        estimatedRawCostUsd: 0.04,
        run: async () => ({ data: { ok: true }, actualRawCostUsd: 0.04 }),
      },
      {
        db: spillDb.db,
        now: new Date('2026-12-10T12:00:00.000Z'),
        isSelfHostedFn: () => false,
        complimentaryOrgIdsEnv: '',
        assertCapabilityFn: async () => ({
          allowed: true,
          usage: overageUsage,
          nonToolWeeklySpentUsd: 29.4,
        }),
      },
    );
    expect(nextCall.usage.billing_mode).toBe('credit_charged');
    expect(nextCall.usage.billed_cents).toBe(10);
    expect(spillDb.getCredits()).toBe(175);
  });
});
