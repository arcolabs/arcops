import { afterEach, describe, expect, test } from 'bun:test';
import type Stripe from 'stripe';

process.env.DATABASE_URL ||= 'postgresql://v2-pricing-test@127.0.0.1:1/test';

import {
  ARCOPS_CLOUD_FREE_EVENTS_LIMIT,
  ARCOPS_CLOUD_FREE_MEMBER_LIMIT,
  ARCOPS_CLOUD_FREE_PRODUCT_LIMIT,
  ARCOPS_GROWTH_MONTHLY_AMOUNT_CENTS,
  ARCOPS_GROWTH_PLAN_CODE,
  ARCOPS_GROWTH_TRIAL_MAX_DAYS,
  ARCOPS_GROWTH_V2_ANNUAL_AMOUNT_CENTS,
  ARCOPS_GROWTH_V2_ANNUAL_MONTHLY_AMOUNT_CENTS,
  ARCOPS_GROWTH_V2_BUNDLED_CREDITS_CENTS,
  ARCOPS_GROWTH_V2_MONTHLY_AMOUNT_CENTS,
  ARCOPS_GROWTH_V2_PRODUCT_LIMIT,
  ARCOPS_STARTER_MONTHLY_AMOUNT_CENTS,
  ARCOPS_STARTER_V2_ANNUAL_AMOUNT_CENTS,
  ARCOPS_STARTER_V2_ANNUAL_MONTHLY_AMOUNT_CENTS,
  ARCOPS_STARTER_V2_BUNDLED_CREDITS_CENTS,
  ARCOPS_STARTER_V2_MONTHLY_AMOUNT_CENTS,
  ARCOPS_STARTER_V2_PRODUCT_LIMIT,
  ARCOPS_STUDIO_V2_ANNUAL_AMOUNT_CENTS,
  ARCOPS_STUDIO_V2_ANNUAL_MONTHLY_AMOUNT_CENTS,
  ARCOPS_STUDIO_V2_BUNDLED_CREDITS_CENTS,
  ARCOPS_STUDIO_V2_MONTHLY_AMOUNT_CENTS,
  ARCOPS_STUDIO_V2_PRODUCT_LIMIT,
  ARCOPS_V2_PLAN_CODE,
  ARCOPS_V2_TOOL_CREDIT_PACK_DOLLARS,
  ARCOPS_V2_TRIAL_DAYS,
  assertGrowthV2Price,
  assertStarterV2Price,
  assertStudioV2Price,
  buildToolCreditTopupIdempotencyKey,
  dueV2BundledCreditCycles,
  missingPlatformBillingConfig,
  normalizeTopupIdempotencyKey,
  PlatformBillingContractError,
  readBillingV2Enabled,
  readPlatformBillingConfig,
  resolveLegacyStarterV2MonthlyPriceIds,
  resolveLegacyStudioV2MonthlyPriceIds,
  resolvePlatformV2TierAndIntervalFromPriceId,
  resolveSelfHostedToolMode,
  resolveWorkspaceTierMeta,
  resolveWorkspaceV2TierMeta,
  snapshotPlatformV2Subscription,
  validateToolCreditTopupCents,
  validateToolCreditTopupDollars,
  type PlatformBillingConfig,
} from './contracts';

const {
  applyVerifiedToolCreditTopup,
  assertWorkspaceCapability,
  createPlatformCheckoutSession,
  createPlatformTopupCheckoutSession,
  PlatformBillingError,
  readWorkspacePlatformBillingView,
} = await import('./service');

const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
});

function makePrice(overrides: Partial<Stripe.Price> = {}): Stripe.Price {
  return {
    id: 'price_starter_v2',
    object: 'price',
    active: true,
    billing_scheme: 'per_unit',
    created: 1,
    currency: 'usd',
    custom_unit_amount: null,
    livemode: false,
    lookup_key: null,
    metadata: {},
    nickname: null,
    product: 'prod_arcops_v2',
    recurring: {
      interval: 'month',
      interval_count: 1,
      meter: null,
      trial_period_days: null,
      usage_type: 'licensed',
    },
    tax_behavior: 'unspecified',
    tiers_mode: null,
    transform_quantity: null,
    type: 'recurring',
    unit_amount: ARCOPS_STARTER_V2_MONTHLY_AMOUNT_CENTS,
    unit_amount_decimal: String(ARCOPS_STARTER_V2_MONTHLY_AMOUNT_CENTS),
    ...overrides,
  } as Stripe.Price;
}

function makeV2Subscription(overrides: Partial<Stripe.Subscription> = {}): Stripe.Subscription {
  return {
    id: 'sub_v2',
    object: 'subscription',
    cancel_at_period_end: false,
    customer: 'cus_v2',
    items: {
      object: 'list',
      data: [
        {
          id: 'si_v2',
          object: 'subscription_item',
          billing_thresholds: null,
          created: 1,
          current_period_start: 1_700_000_000,
          current_period_end: 1_702_592_000,
          discounts: [],
          metadata: {},
          price: makePrice(),
          quantity: 1,
          subscription: 'sub_v2',
          tax_rates: [],
        } as unknown as Stripe.SubscriptionItem,
      ],
      has_more: false,
      url: '/v1/subscription_items',
    },
    livemode: false,
    metadata: {
      arcops_site_id: '42',
      arcops_org_id: 'org_v2',
      arcops_plan_code: ARCOPS_V2_PLAN_CODE,
      arcops_plan_tier: 'starter_v2',
    },
    status: 'active',
    trial_start: null,
    trial_end: null,
    ...overrides,
  } as Stripe.Subscription;
}

describe('Arcops V2 billing contracts & legacy invariance', () => {
  test('preserves V1 defaults ($39/$99 + 30d trial) when ARCOPS_BILLING_V2 is unset or 0', async () => {
    delete process.env.ARCOPS_BILLING_V2;
    expect(readBillingV2Enabled({})).toBe(false);
    expect(readBillingV2Enabled({ ARCOPS_BILLING_V2: '0' })).toBe(false);

    expect(ARCOPS_STARTER_MONTHLY_AMOUNT_CENTS).toBe(3_900);
    expect(ARCOPS_GROWTH_MONTHLY_AMOUNT_CENTS).toBe(9_900);
    expect(ARCOPS_GROWTH_TRIAL_MAX_DAYS).toBe(30);

    const v1Config = readPlatformBillingConfig({
      ARCOPS_STRIPE_SECRET_KEY: 'sk_test_v1',
      ARCOPS_STRIPE_WEBHOOK_SECRET: 'whsec_v1',
      ARCOPS_STRIPE_PRICE_GROWTH_MONTHLY: 'price_growth_v1',
      BETTER_AUTH_URL: 'https://arcops.cc',
    });
    expect(v1Config.billingV2Enabled).toBe(false);
    expect(missingPlatformBillingConfig(v1Config, 'checkout')).toEqual([]);

    expect(resolveWorkspaceTierMeta('free_trial', 'org_a')).toEqual({
      plan_name: 'Free',
      plan_price_monthly_cents: 0,
      product_limit: 1,
      weekly_limit_usd: 1.2,
    });
    expect(resolveWorkspaceTierMeta('starter', 'org_a')).toEqual({
      plan_name: 'Pro',
      plan_price_monthly_cents: 3_900,
      product_limit: 1,
      weekly_limit_usd: 6,
    });
    expect(resolveWorkspaceTierMeta('pro', 'org_a')).toEqual({
      plan_name: 'Ultra',
      plan_price_monthly_cents: 9_900,
      product_limit: 5,
      weekly_limit_usd: 30,
    });

    const v1View = await readWorkspacePlatformBillingView('org_v1', new Date(), {
      readWorkspaceUsageAndSettingsFn: async () => ({
        settings: {
          timezone: 'Auto-detect',
          autoReview: true,
          computerExecutionPolicy: 'ask_first',
          customRules: [],
        },
        usage: {
          plan_tier: 'free_trial',
          plan_name: 'Free',
          plan_price_monthly_cents: 0,
          product_limit: 1,
          products_used: 0,
          is_complimentary: false,
          weekly_used_percent: 0,
          weekly_spent_usd: 0,
          weekly_limit_usd: 1.2,
          resets_in_days: 7,
          resets_at: '2026-12-18T00:00:00.000Z',
          credits_remaining_cents: 0,
          monthly_additional_usage_cents: 0,
          monthly_additional_limit_cents: null,
          auto_top_up: { enabled: false, threshold_cents: 500, amount_cents: 2000 },
        },
      }),
    });
    expect(v1View.plan.amount_cents).toBe(9_900);
    expect(v1View.plan.trial_days).toBe(30);
    expect(v1View.v2).toBeUndefined();

    for (const v2Plan of ['starter_v2', 'growth_v2', 'studio_v2'] as const) {
      await expect(
        createPlatformCheckoutSession({
          orgId: 'org_v1',
          siteId: 1,
          billingEmail: 'founder@example.com',
          plan: v2Plan,
          config: {
            ...v1Config,
            checkoutEnabled: true,
          },
        }),
      ).rejects.toMatchObject({ code: 'invalid_checkout_plan', httpStatus: 422 });
    }
  });

  test('enforces V2 Cloud Free ($0), Starter ($19), Growth ($49), and Studio ($99) contracts behind ARCOPS_BILLING_V2=1', async () => {
    expect(ARCOPS_V2_TRIAL_DAYS).toBe(0);
    expect(ARCOPS_CLOUD_FREE_PRODUCT_LIMIT).toBe(1);
    expect(ARCOPS_CLOUD_FREE_MEMBER_LIMIT).toBe(1);
    expect(ARCOPS_CLOUD_FREE_EVENTS_LIMIT).toBe(25_000);
    expect(ARCOPS_STARTER_V2_MONTHLY_AMOUNT_CENTS).toBe(1_900);
    expect(ARCOPS_STARTER_V2_ANNUAL_MONTHLY_AMOUNT_CENTS).toBe(1_500);
    expect(ARCOPS_GROWTH_V2_MONTHLY_AMOUNT_CENTS).toBe(4_900);
    expect(ARCOPS_GROWTH_V2_ANNUAL_MONTHLY_AMOUNT_CENTS).toBe(3_900);
    expect(ARCOPS_STUDIO_V2_MONTHLY_AMOUNT_CENTS).toBe(9_900);
    expect(ARCOPS_STUDIO_V2_ANNUAL_MONTHLY_AMOUNT_CENTS).toBe(7_900);
    expect(ARCOPS_STARTER_V2_PRODUCT_LIMIT).toBe(3);
    expect(ARCOPS_GROWTH_V2_PRODUCT_LIMIT).toBe(10);
    expect(ARCOPS_STUDIO_V2_PRODUCT_LIMIT).toBe(30);
    expect(ARCOPS_STARTER_V2_BUNDLED_CREDITS_CENTS).toBe(500);
    expect(ARCOPS_GROWTH_V2_BUNDLED_CREDITS_CENTS).toBe(1_500);
    expect(ARCOPS_STUDIO_V2_BUNDLED_CREDITS_CENTS).toBe(3_500);

    const missingV2 = readPlatformBillingConfig({
      ARCOPS_BILLING_V2: '1',
      ARCOPS_STRIPE_SECRET_KEY: 'sk_test_v2',
      ARCOPS_STRIPE_WEBHOOK_SECRET: 'whsec_v2',
      BETTER_AUTH_URL: 'https://arcops.cc',
    });
    expect(missingV2.billingV2Enabled).toBe(true);
    expect(missingPlatformBillingConfig(missingV2, 'checkout')).toEqual([
      'ARCOPS_STRIPE_PRICE_STARTER_V2_MONTHLY',
      'ARCOPS_STRIPE_PRICE_STARTER_V2_ANNUAL',
      'ARCOPS_STRIPE_PRICE_GROWTH_V2_MONTHLY',
      'ARCOPS_STRIPE_PRICE_GROWTH_V2_ANNUAL',
      'ARCOPS_STRIPE_PRICE_STUDIO_V2_MONTHLY',
      'ARCOPS_STRIPE_PRICE_STUDIO_V2_ANNUAL',
    ]);

    expect(ARCOPS_STARTER_V2_ANNUAL_AMOUNT_CENTS).toBe(18_000);
    expect(ARCOPS_GROWTH_V2_ANNUAL_AMOUNT_CENTS).toBe(46_800);
    expect(ARCOPS_STUDIO_V2_ANNUAL_AMOUNT_CENTS).toBe(94_800);

    expect(() => assertStarterV2Price(makePrice(), 'price_starter_v2')).not.toThrow();
    expect(() =>
      assertStarterV2Price(
        makePrice({
          id: 'price_starter_v2_annual',
          unit_amount: 18_000,
          recurring: {
            interval: 'year',
            interval_count: 1,
            meter: null,
            trial_period_days: null,
            usage_type: 'licensed',
          },
        }),
        'price_starter_v2_annual',
        'year',
      ),
    ).not.toThrow();
    expect(() =>
      assertStarterV2Price(makePrice({ unit_amount: 2_900 }), 'price_starter_v2'),
    ).toThrow(new PlatformBillingContractError('billing_price_contract_mismatch'));

    expect(() =>
      assertGrowthV2Price(
        makePrice({ id: 'price_growth_v2', unit_amount: 4_900 }),
        'price_growth_v2',
      ),
    ).not.toThrow();
    expect(() =>
      assertGrowthV2Price(
        makePrice({
          id: 'price_growth_v2_annual',
          unit_amount: 46_800,
          recurring: {
            interval: 'year',
            interval_count: 1,
            meter: null,
            trial_period_days: null,
            usage_type: 'licensed',
          },
        }),
        'price_growth_v2_annual',
        'year',
      ),
    ).not.toThrow();
    expect(() =>
      assertGrowthV2Price(
        makePrice({ id: 'price_growth_v2', unit_amount: 7_900 }),
        'price_growth_v2',
      ),
    ).toThrow(new PlatformBillingContractError('billing_price_contract_mismatch'));

    expect(() =>
      assertStudioV2Price(
        makePrice({ id: 'price_studio_v2', unit_amount: 9_900 }),
        'price_studio_v2',
      ),
    ).not.toThrow();
    expect(() =>
      assertStudioV2Price(
        makePrice({
          id: 'price_studio_v2_annual',
          unit_amount: 94_800,
          recurring: {
            interval: 'year',
            interval_count: 1,
            meter: null,
            trial_period_days: null,
            usage_type: 'licensed',
          },
        }),
        'price_studio_v2_annual',
        'year',
      ),
    ).not.toThrow();
    expect(() =>
      assertStudioV2Price(
        makePrice({ id: 'price_studio_v2', unit_amount: 4_900 }),
        'price_studio_v2',
      ),
    ).toThrow(new PlatformBillingContractError('billing_price_contract_mismatch'));

    expect(resolveWorkspaceV2TierMeta('cloud_free', 'org_v2')).toEqual({
      plan_tier: 'cloud_free',
      plan_name: 'Cloud Free',
      plan_price_monthly_cents: 0,
      plan_price_annual_monthly_cents: 0,
      product_limit: 1,
      member_limit: 1,
      events_limit_monthly: 25_000,
      bundled_tool_credits_cents: 0,
      trial_days: 0,
      unlimited_team_members: false,
      outbound_support_enabled: false,
      cli_mcp_daemon_included: false,
      builtin_seo_authority_included: true,
      per_product_agent_isolation: false,
      team_alerts_included: false,
      permanent_free_cloud_tier: true,
    });
    expect(resolveWorkspaceV2TierMeta('starter_v2', 'org_v2')).toEqual({
      plan_tier: 'starter_v2',
      plan_name: 'Starter',
      plan_price_monthly_cents: 1_900,
      plan_price_annual_monthly_cents: 1_500,
      product_limit: 3,
      member_limit: null,
      events_limit_monthly: null,
      bundled_tool_credits_cents: 500,
      trial_days: 0,
      unlimited_team_members: true,
      outbound_support_enabled: true,
      cli_mcp_daemon_included: true,
      builtin_seo_authority_included: true,
      per_product_agent_isolation: false,
      team_alerts_included: false,
      permanent_free_cloud_tier: true,
    });
    expect(resolveWorkspaceV2TierMeta('growth_v2', 'org_v2')).toEqual({
      plan_tier: 'growth_v2',
      plan_name: 'Growth',
      plan_price_monthly_cents: 4_900,
      plan_price_annual_monthly_cents: 3_900,
      product_limit: 10,
      member_limit: null,
      events_limit_monthly: null,
      bundled_tool_credits_cents: 1_500,
      trial_days: 0,
      unlimited_team_members: true,
      outbound_support_enabled: true,
      cli_mcp_daemon_included: true,
      builtin_seo_authority_included: true,
      per_product_agent_isolation: true,
      team_alerts_included: true,
      permanent_free_cloud_tier: true,
    });
    expect(
      resolveWorkspaceV2TierMeta('studio_v2', 'org_v2', {
        ARCOPS_PRODUCT_LIMIT_OVERRIDES: 'org_v2:50',
      }),
    ).toEqual({
      plan_tier: 'studio_v2',
      plan_name: 'Studio',
      plan_price_monthly_cents: 9_900,
      plan_price_annual_monthly_cents: 7_900,
      product_limit: 50,
      member_limit: null,
      events_limit_monthly: null,
      bundled_tool_credits_cents: 3_500,
      trial_days: 0,
      unlimited_team_members: true,
      outbound_support_enabled: true,
      cli_mcp_daemon_included: true,
      builtin_seo_authority_included: true,
      per_product_agent_isolation: true,
      team_alerts_included: true,
      permanent_free_cloud_tier: true,
    });

    const priceIds = {
      starterV2MonthlyPriceId: 'price_starter_v2',
      starterV2AnnualPriceId: 'price_starter_v2_annual',
      growthV2MonthlyPriceId: 'price_growth_v2',
      growthV2AnnualPriceId: 'price_growth_v2_annual',
      studioV2MonthlyPriceId: 'price_studio_v2',
      studioV2AnnualPriceId: 'price_studio_v2_annual',
      legacyStudioV2MonthlyPriceIds: ['price_1U7bzKE9SxlX0Zblhb1vYGwB'],
      legacyStarterV2MonthlyPriceIds: ['price_1UUuFRE9SxlX0Zbl3Hu4uYiX'],
    };
    const starterSnap = snapshotPlatformV2Subscription(makeV2Subscription(), priceIds);
    expect(starterSnap).toMatchObject({
      siteId: 42,
      orgId: 'org_v2',
      planCode: ARCOPS_V2_PLAN_CODE,
      planTier: 'starter_v2',
      billingInterval: 'month',
      status: 'active',
    });
    expect(starterSnap.trialStartedAt).toBeNull();
    expect(starterSnap.trialEndsAt).toBeNull();

    const annualGrowthSub = makeV2Subscription({
      items: {
        ...makeV2Subscription().items,
        data: [
          {
            ...makeV2Subscription().items.data[0]!,
            price: makePrice({
              id: 'price_growth_v2_annual',
              unit_amount: 46_800,
              recurring: {
                interval: 'year',
                interval_count: 1,
                meter: null,
                trial_period_days: null,
                usage_type: 'licensed',
              },
            }),
          } as unknown as Stripe.SubscriptionItem,
        ],
      },
    });
    expect(snapshotPlatformV2Subscription(annualGrowthSub, priceIds)).toMatchObject({
      planTier: 'growth_v2',
      billingInterval: 'year',
      unitAmountCents: 46_800,
    });

    const grandfatheredLegacy99Sub = makeV2Subscription({
      metadata: {
        arcops_site_id: '42',
        arcops_org_id: 'org_v2',
        arcops_plan_code: ARCOPS_GROWTH_PLAN_CODE,
      },
      items: {
        ...makeV2Subscription().items,
        data: [
          {
            ...makeV2Subscription().items.data[0]!,
            price: makePrice({
              id: 'price_1U7bzKE9SxlX0Zblhb1vYGwB',
              active: false,
              unit_amount: 9_900,
            }),
          } as unknown as Stripe.SubscriptionItem,
        ],
      },
    });
    expect(snapshotPlatformV2Subscription(grandfatheredLegacy99Sub, priceIds)).toMatchObject({
      planTier: 'studio_v2',
      billingInterval: 'month',
      stripePriceId: 'price_1U7bzKE9SxlX0Zblhb1vYGwB',
      unitAmountCents: 9_900,
    });

    const grandfatheredLegacy39Sub = makeV2Subscription({
      metadata: {
        arcops_site_id: '42',
        arcops_org_id: 'org_v2',
        arcops_plan_code: ARCOPS_GROWTH_PLAN_CODE,
      },
      items: {
        ...makeV2Subscription().items,
        data: [
          {
            ...makeV2Subscription().items.data[0]!,
            price: makePrice({
              id: 'price_1UUuFRE9SxlX0Zbl3Hu4uYiX',
              active: false,
              unit_amount: 3_900,
            }),
          } as unknown as Stripe.SubscriptionItem,
        ],
      },
    });
    expect(snapshotPlatformV2Subscription(grandfatheredLegacy39Sub, priceIds)).toMatchObject({
      planTier: 'starter_v2',
      billingInterval: 'month',
      stripePriceId: 'price_1UUuFRE9SxlX0Zbl3Hu4uYiX',
      unitAmountCents: 3_900,
    });

    const fallbackConfig = readPlatformBillingConfig({
      ARCOPS_BILLING_V2: '1',
      ARCOPS_STRIPE_PRICE_GROWTH_MONTHLY: 'price_1U7bzKE9SxlX0Zblhb1vYGwB',
      ARCOPS_STRIPE_PRICE_STARTER_MONTHLY: 'price_1UUuFRE9SxlX0Zbl3Hu4uYiX',
      ARCOPS_STRIPE_PRICE_STARTER_V2_MONTHLY: 'price_starter_v2',
      ARCOPS_STRIPE_PRICE_STARTER_V2_ANNUAL: 'price_starter_v2_annual',
      ARCOPS_STRIPE_PRICE_GROWTH_V2_MONTHLY: 'price_growth_v2',
      ARCOPS_STRIPE_PRICE_GROWTH_V2_ANNUAL: 'price_growth_v2_annual',
      ARCOPS_STRIPE_PRICE_STUDIO_V2_MONTHLY: 'price_studio_v2',
      ARCOPS_STRIPE_PRICE_STUDIO_V2_ANNUAL: 'price_studio_v2_annual',
    });
    expect(resolveLegacyStudioV2MonthlyPriceIds(fallbackConfig)).toContain(
      'price_1U7bzKE9SxlX0Zblhb1vYGwB',
    );
    expect(resolveLegacyStarterV2MonthlyPriceIds(fallbackConfig)).toContain(
      'price_1UUuFRE9SxlX0Zbl3Hu4uYiX',
    );
    expect(
      resolvePlatformV2TierAndIntervalFromPriceId(fallbackConfig, 'price_1U7bzKE9SxlX0Zblhb1vYGwB'),
    ).toEqual({ planTier: 'studio_v2', interval: 'month', legacyGrandfathered: true });
    expect(
      resolvePlatformV2TierAndIntervalFromPriceId(fallbackConfig, 'price_studio_v2_annual'),
    ).toEqual({ planTier: 'studio_v2', interval: 'year', legacyGrandfathered: false });

    const growthSub = makeV2Subscription({
      items: {
        ...makeV2Subscription().items,
        data: [
          {
            ...makeV2Subscription().items.data[0]!,
            price: makePrice({ id: 'price_growth_v2', unit_amount: 4_900 }),
          } as unknown as Stripe.SubscriptionItem,
        ],
      },
    });
    expect(snapshotPlatformV2Subscription(growthSub, priceIds).planTier).toBe('growth_v2');

    const studioSub = makeV2Subscription({
      items: {
        ...makeV2Subscription().items,
        data: [
          {
            ...makeV2Subscription().items.data[0]!,
            price: makePrice({ id: 'price_studio_v2', unit_amount: 9_900 }),
          } as unknown as Stripe.SubscriptionItem,
        ],
      },
    });
    expect(snapshotPlatformV2Subscription(studioSub, priceIds).planTier).toBe('studio_v2');

    process.env.ARCOPS_BILLING_V2 = '1';
    process.env.ARCOPS_CHECKOUT_ENABLED = '1';
    process.env.ARCOPS_STRIPE_PRICE_STARTER_V2_MONTHLY = 'price_starter_v2';
    process.env.ARCOPS_STRIPE_PRICE_STARTER_V2_ANNUAL = 'price_starter_v2_annual';
    process.env.ARCOPS_STRIPE_PRICE_GROWTH_V2_MONTHLY = 'price_growth_v2';
    process.env.ARCOPS_STRIPE_PRICE_GROWTH_V2_ANNUAL = 'price_growth_v2_annual';
    process.env.ARCOPS_STRIPE_PRICE_STUDIO_V2_MONTHLY = 'price_studio_v2';
    process.env.ARCOPS_STRIPE_PRICE_STUDIO_V2_ANNUAL = 'price_studio_v2_annual';
    const v2View = await readWorkspacePlatformBillingView('org_v2', new Date(), {
      readWorkspaceUsageAndSettingsFn: async () => ({
        settings: {
          timezone: 'Auto-detect',
          autoReview: true,
          computerExecutionPolicy: 'ask_first',
          customRules: [],
        },
        usage: {
          plan_tier: 'free_trial',
          plan_name: 'Free',
          plan_price_monthly_cents: 0,
          product_limit: 1,
          products_used: 0,
          is_complimentary: false,
          weekly_used_percent: 0,
          weekly_spent_usd: 0,
          weekly_limit_usd: 1.2,
          resets_in_days: 7,
          resets_at: '2026-12-18T00:00:00.000Z',
          credits_remaining_cents: 0,
          monthly_additional_usage_cents: 0,
          monthly_additional_limit_cents: null,
          auto_top_up: { enabled: false, threshold_cents: 500, amount_cents: 2000 },
        },
      }),
    });
    expect(v2View.v2).toMatchObject({
      enabled: true,
      trial_days: 0,
      permanent_free_cloud_tier: true,
      active_tier: 'cloud_free',
      active_interval: null,
      topup_packs_enabled: true,
      topup_pack_dollars: [10, 25, 100],
    });
    expect(v2View.v2?.tiers.cloud_free.plan_price_monthly_cents).toBe(0);
    expect(v2View.v2?.tiers.starter_v2.plan_price_monthly_cents).toBe(1_900);
    expect(v2View.v2?.tiers.growth_v2.plan_price_monthly_cents).toBe(4_900);
    expect(v2View.v2?.tiers.studio_v2.plan_price_monthly_cents).toBe(9_900);
  });

  test('enables V2 Managed Tool Credits top-up packs ($10/$25/$100) and enforces full threat-model guards', async () => {
    expect([...ARCOPS_V2_TOOL_CREDIT_PACK_DOLLARS]).toEqual([10, 25, 100]);

    for (const valid of [10, 25, 100]) {
      expect(validateToolCreditTopupDollars(valid, { billingV2: true })).toBe(valid);
      expect(validateToolCreditTopupCents(valid * 100, { billingV2: true })).toBe(valid * 100);
    }
    for (const invalid of [5, 15, 20, 50, 200, 0, -10, 10.5, '10', null]) {
      expect(() => validateToolCreditTopupDollars(invalid, { billingV2: true })).toThrow(
        new PlatformBillingContractError('invalid_topup_pack_amount'),
      );
    }
    for (const invalidCents of [500, 1_500, 2_000, 5_000, 999, 0, -100]) {
      expect(() => validateToolCreditTopupCents(invalidCents, { billingV2: true })).toThrow(
        new PlatformBillingContractError('invalid_topup_pack_amount'),
      );
    }

    // Legacy V1 allowlist stays isolated
    expect(validateToolCreditTopupDollars(5, { billingV2: false })).toBe(5);
    expect(() => validateToolCreditTopupDollars(10, { billingV2: false })).toThrow(
      new PlatformBillingContractError('invalid_topup_pack_amount'),
    );

    expect(normalizeTopupIdempotencyKey('req_12345678')).toBe('req_12345678');
    expect(() => normalizeTopupIdempotencyKey('bad key with spaces!')).toThrow(
      new PlatformBillingContractError('invalid_idempotency_key'),
    );
    expect(
      buildToolCreditTopupIdempotencyKey({
        orgId: 'org_v2',
        siteId: 42,
        amountCents: 2_500,
        clientKey: 'req_12345678',
      }),
    ).toBe('arcops-topup:v2:org_v2:42:2500:req_12345678');

    const v2Config: PlatformBillingConfig = {
      checkoutEnabled: true,
      enforcementEnabled: true,
      automaticTaxEnabled: false,
      expectedLivemode: false,
      secretKey: 'sk_test_v2',
      webhookSecret: 'whsec_v2',
      growthMonthlyPriceId: null,
      starterV2MonthlyPriceId: 'price_starter_v2',
      starterV2AnnualPriceId: 'price_starter_v2_annual',
      growthV2MonthlyPriceId: 'price_growth_v2',
      growthV2AnnualPriceId: 'price_growth_v2_annual',
      studioV2MonthlyPriceId: 'price_studio_v2',
      studioV2AnnualPriceId: 'price_studio_v2_annual',
      billingV2Enabled: true,
      appUrl: 'https://arcops.cc',
    };

    const createdSessions: Array<{ params: any; opts: any }> = [];
    const mockStripe = {
      prices: {
        retrieve: async () => {
          throw new Error('V2 top-up checkout must not depend on legacy growthMonthlyPriceId');
        },
      },
      checkout: {
        sessions: {
          create: async (params: any, opts: any) => {
            createdSessions.push({ params, opts });
            return {
              id: `cs_topup_v2_${params.line_items[0].price_data.unit_amount}`,
              url: `https://checkout.stripe.com/c/pay/cs_topup_v2_${params.line_items[0].price_data.unit_amount}`,
              expires_at: Math.floor(Date.now() / 1_000) + 3600,
            };
          },
        },
      },
    } as unknown as Stripe;

    for (const dollars of [10, 25, 100] as const) {
      const session = await createPlatformTopupCheckoutSession({
        orgId: 'org_v2_cloud_free',
        siteId: 42,
        billingEmail: 'founder@example.com',
        amountDollars: dollars,
        idempotencyKey: `req_topup_${dollars}`,
        stripe: mockStripe,
        config: v2Config,
      });
      expect(session.id).toBe(`cs_topup_v2_${dollars * 100}`);
      expect(session.reused).toBe(false);
    }
    expect(createdSessions).toHaveLength(3);
    expect(createdSessions[1]!.params).toMatchObject({
      mode: 'payment',
      payment_method_types: ['card'],
      client_reference_id: '42',
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: 'usd',
            unit_amount: 2_500,
          },
        },
      ],
      metadata: {
        arcops_kind: 'credit_topup',
        arcops_org_id: 'org_v2_cloud_free',
        arcops_site_id: '42',
        arcops_amount_cents: '2500',
        arcops_topup_pack_dollars: '25',
        arcops_billing_version: 'v2',
      },
    });
    expect(createdSessions[1]!.opts.idempotencyKey).toBe(
      'arcops-topup:v2:org_v2_cloud_free:42:2500:req_topup_25',
    );

    for (const invalidDollars of [5, 15, 20, 50, -10, 10.5] as unknown as number[]) {
      await expect(
        createPlatformTopupCheckoutSession({
          orgId: 'org_v2_cloud_free',
          siteId: 42,
          billingEmail: 'founder@example.com',
          amountDollars: invalidDollars,
          stripe: mockStripe,
          config: v2Config,
        }),
      ).rejects.toMatchObject({ code: 'invalid_topup_pack_amount', httpStatus: 422 });
    }

    // Threat model & replay-safe verification
    const appliedSessions = new Set<string>();
    let balanceCents = 0;
    const applyTopupFn = async (_orgId: string, sessionId: string, amountCents: number) => {
      if (appliedSessions.has(sessionId)) {
        return { applied: false, creditsBalanceCents: balanceCents };
      }
      appliedSessions.add(sessionId);
      balanceCents += amountCents;
      return { applied: true, creditsBalanceCents: balanceCents };
    };

    await expect(
      applyVerifiedToolCreditTopup({
        orgId: 'org_v2',
        checkoutSessionId: 'cs_bad_amount',
        amountCents: 5_000,
        amountTotalCents: 5_000,
        currency: 'usd',
        paymentStatus: 'paid',
        sessionStatus: 'complete',
        livemode: false,
        config: v2Config,
        applyTopupFn,
      }),
    ).rejects.toMatchObject({ code: 'invalid_topup_pack_amount', httpStatus: 422 });

    await expect(
      applyVerifiedToolCreditTopup({
        orgId: 'org_v2',
        checkoutSessionId: 'cs_mismatch',
        amountCents: 2_500,
        amountTotalCents: 1_000,
        currency: 'usd',
        paymentStatus: 'paid',
        sessionStatus: 'complete',
        livemode: false,
        config: v2Config,
        applyTopupFn,
      }),
    ).rejects.toMatchObject({ code: 'topup_amount_mismatch', httpStatus: 409 });

    await expect(
      applyVerifiedToolCreditTopup({
        orgId: 'org_v2',
        checkoutSessionId: 'cs_bad_currency',
        amountCents: 2_500,
        amountTotalCents: 2_500,
        currency: 'eur',
        paymentStatus: 'paid',
        sessionStatus: 'complete',
        livemode: false,
        config: v2Config,
        applyTopupFn,
      }),
    ).rejects.toMatchObject({ code: 'topup_currency_mismatch', httpStatus: 409 });

    await expect(
      applyVerifiedToolCreditTopup({
        orgId: 'org_v2',
        checkoutSessionId: 'cs_unpaid',
        amountCents: 2_500,
        amountTotalCents: 2_500,
        currency: 'usd',
        paymentStatus: 'unpaid',
        sessionStatus: 'complete',
        livemode: false,
        config: v2Config,
        applyTopupFn,
      }),
    ).rejects.toMatchObject({ code: 'topup_payment_not_paid', httpStatus: 409 });

    await expect(
      applyVerifiedToolCreditTopup({
        orgId: 'org_v2',
        checkoutSessionId: 'cs_wrong_livemode',
        amountCents: 2_500,
        amountTotalCents: 2_500,
        currency: 'usd',
        paymentStatus: 'paid',
        sessionStatus: 'complete',
        livemode: true,
        config: v2Config,
        applyTopupFn,
      }),
    ).rejects.toMatchObject({ code: 'billing_livemode_mismatch', httpStatus: 409 });

    await expect(
      applyVerifiedToolCreditTopup({
        orgId: 'org_other',
        expectedOrgId: 'org_v2',
        checkoutSessionId: 'cs_cross_org',
        amountCents: 2_500,
        amountTotalCents: 2_500,
        currency: 'usd',
        paymentStatus: 'paid',
        sessionStatus: 'complete',
        livemode: false,
        config: v2Config,
        applyTopupFn,
      }),
    ).rejects.toMatchObject({ code: 'billing_topup_org_mismatch', httpStatus: 409 });

    const first = await applyVerifiedToolCreditTopup({
      orgId: 'org_v2',
      checkoutSessionId: 'cs_topup_v2_25',
      amountCents: 2_500,
      amountTotalCents: 2_500,
      currency: 'usd',
      paymentStatus: 'paid',
      sessionStatus: 'complete',
      livemode: false,
      config: v2Config,
      applyTopupFn,
    });
    expect(first).toEqual({ applied: true, duplicate: false, creditsBalanceCents: 2_500 });

    const replay = await applyVerifiedToolCreditTopup({
      orgId: 'org_v2',
      checkoutSessionId: 'cs_topup_v2_25',
      amountCents: 2_500,
      amountTotalCents: 2_500,
      currency: 'usd',
      paymentStatus: 'paid',
      sessionStatus: 'complete',
      livemode: false,
      config: v2Config,
      applyTopupFn,
    });
    expect(replay).toEqual({ applied: false, duplicate: true, creditsBalanceCents: 2_500 });
    expect(balanceCents).toBe(2_500);
  });

  test('enforces self-hosted unlimited server bypass and optional ARCOPS_TOOL_KEY proxy mode', async () => {
    const selfHostedNoKey = resolveSelfHostedToolMode({ ARCOPS_SELF_HOSTED: '1' });
    expect(selfHostedNoKey).toEqual({
      selfHosted: true,
      unlimitedServerBypass: true,
      toolProxyConfigured: false,
      toolUrl: 'https://arcops.cc',
      hasToolKey: false,
    });

    const selfHostedWithKey = resolveSelfHostedToolMode({
      ARCOPS_SELF_HOSTED: '1',
      ARCOPS_TOOL_KEY: 'arcops_live_tool_key',
      ARCOPS_TOOL_URL: 'https://arcops.cc/',
    });
    expect(selfHostedWithKey).toEqual({
      selfHosted: true,
      unlimitedServerBypass: true,
      toolProxyConfigured: true,
      toolUrl: 'https://arcops.cc',
      hasToolKey: true,
    });

    const config = readPlatformBillingConfig({
      ARCOPS_SELF_HOSTED: '1',
      ARCOPS_BILLING_V2: '1',
      ARCOPS_CHECKOUT_ENABLED: '1',
      ARCOPS_BILLING_ENFORCEMENT_ENABLED: '1',
    });
    expect(config.checkoutEnabled).toBe(false);
    expect(config.enforcementEnabled).toBe(false);
    expect(config.billingV2Enabled).toBe(true);

    for (const capability of [
      'add_product',
      'schedule_routine',
      'github_pr_publish',
      'x_api_publish',
      'outbound_email_send',
      'custom_email_domain',
      'dataforseo_research',
      'image_generation',
    ] as const) {
      const decision = await assertWorkspaceCapability('org_selfhosted', capability, { config });
      expect(decision.allowed).toBe(true);
    }

    await expect(
      createPlatformCheckoutSession({
        orgId: 'org_selfhosted',
        siteId: 1,
        billingEmail: 'selfhost@example.com',
        plan: 'starter_v2',
        config: {
          ...config,
          secretKey: 'sk_test_x',
          webhookSecret: 'whsec_x',
          starterV2MonthlyPriceId: 'price_starter_v2',
          starterV2AnnualPriceId: 'price_starter_v2_annual',
          growthV2MonthlyPriceId: 'price_growth_v2',
          growthV2AnnualPriceId: 'price_growth_v2_annual',
          studioV2MonthlyPriceId: 'price_studio_v2',
          studioV2AnnualPriceId: 'price_studio_v2_annual',
          appUrl: 'https://selfhost.example.com',
        },
      }),
    ).rejects.toBeInstanceOf(PlatformBillingError);
  });

  test('in-flight V1 $20 top-up completes under billingV2Enabled using session billingVersion and legacy Starter V2 price reconciles', async () => {
    const configV2 = {
      ...readPlatformBillingConfig({
        ARCOPS_BILLING_V2: '1',
        ARCOPS_STRIPE_LIVEMODE: '0',
      }),
      expectedLivemode: false,
      billingV2Enabled: true,
    };

    const applied: Array<{ orgId: string; sessionId: string; amountCents: number }> = [];
    const res = await applyVerifiedToolCreditTopup({
      orgId: 'org_cutover',
      checkoutSessionId: 'cs_test_v1_20usd',
      amountCents: 2_000,
      amountTotalCents: 2_000,
      billingVersion: 'v1',
      paymentStatus: 'paid',
      sessionStatus: 'complete',
      livemode: false,
      config: configV2,
      applyTopupFn: async (orgId, sessionId, amountCents) => {
        applied.push({ orgId, sessionId, amountCents });
        return { applied: true, creditsBalanceCents: amountCents };
      },
    });
    expect(res.applied).toBe(true);
    expect(applied).toEqual([
      { orgId: 'org_cutover', sessionId: 'cs_test_v1_20usd', amountCents: 2_000 },
    ]);

    const legacySub = {
      id: 'sub_legacy_starter_v2',
      customer: 'cus_legacy_starter',
      status: 'active',
      livemode: false,
      cancel_at_period_end: false,
      trial_start: null,
      trial_end: null,
      metadata: {
        arcops_site_id: '7',
        arcops_org_id: 'org_legacy_v2',
        arcops_plan_code: ARCOPS_V2_PLAN_CODE,
      },
      items: {
        data: [
          {
            quantity: 1,
            current_period_start: 1_760_000_000,
            current_period_end: 1_762_592_000,
            price: {
              id: 'price_starter_v2_2900_legacy',
              active: false,
              type: 'recurring',
              unit_amount: 2_900,
              currency: 'usd',
              livemode: false,
              recurring: { interval: 'month', interval_count: 1 },
            },
          },
        ],
      },
    } as unknown as Stripe.Subscription;

    const snap = snapshotPlatformV2Subscription(legacySub, {
      starterV2MonthlyPriceId: 'price_starter_v2_1900',
      legacyStarterV2MonthlyPriceIds: ['price_starter_v2_2900_legacy'],
      growthV2MonthlyPriceId: 'price_growth_v2_4900',
      studioV2MonthlyPriceId: 'price_studio_v2_9900',
    });
    expect(snap.planTier).toBe('starter_v2');
    expect(snap.stripePriceId).toBe('price_starter_v2_2900_legacy');

    // Annual V2 bundled Tool Credit cycles emit 1 grant per elapsed UTC month (clamped, capped at 12)
    const start = new Date('2026-01-31T12:00:00.000Z');
    const end = new Date('2027-01-31T12:00:00.000Z');
    expect(
      dueV2BundledCreditCycles({
        billingInterval: 'year',
        currentPeriodStart: start,
        currentPeriodEnd: end,
        now: new Date('2026-01-31T12:05:00.000Z'),
      }).map((d) => d.toISOString()),
    ).toEqual(['2026-01-31T12:00:00.000Z']);
    expect(
      dueV2BundledCreditCycles({
        billingInterval: 'year',
        currentPeriodStart: start,
        currentPeriodEnd: end,
        now: new Date('2026-04-02T00:00:00.000Z'),
      }).map((d) => d.toISOString()),
    ).toEqual(['2026-01-31T12:00:00.000Z', '2026-02-28T12:00:00.000Z', '2026-03-31T12:00:00.000Z']);
    expect(
      dueV2BundledCreditCycles({
        billingInterval: 'year',
        currentPeriodStart: start,
        currentPeriodEnd: end,
        now: new Date('2027-05-01T00:00:00.000Z'),
      }),
    ).toHaveLength(12);
    expect(
      dueV2BundledCreditCycles({
        billingInterval: 'month',
        currentPeriodStart: start,
        currentPeriodEnd: new Date('2026-02-28T12:00:00.000Z'),
        now: new Date('2026-02-20T00:00:00.000Z'),
      }),
    ).toHaveLength(1);
  });
});
