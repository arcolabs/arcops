import { afterEach, describe, expect, test } from 'bun:test';
import type Stripe from 'stripe';

import {
  assertGrowthPrice,
  assertStarterPrice,
  dailyEmployeeAccessAllowed,
  decidePaidAction,
  entitlementAccessState,
  missingPlatformBillingConfig,
  parseComplimentaryOrgIds,
  parseProductLimitOverrides,
  platformBillingManagementMode,
  PlatformBillingContractError,
  readPlatformBillingConfig,
  resolveWorkspaceTierMeta,
  snapshotGrowthSubscription,
  subscriptionIdFromPlatformEvent,
} from './contracts';

const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
});

function price(overrides: Partial<Stripe.Price> = {}): Stripe.Price {
  return {
    id: 'price_growth',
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
    product: 'prod_arcops',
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
    unit_amount: 9900,
    unit_amount_decimal: '9900',
    ...overrides,
  } as Stripe.Price;
}

function subscription(overrides: Partial<Stripe.Subscription> = {}): Stripe.Subscription {
  return {
    id: 'sub_growth',
    object: 'subscription',
    cancel_at_period_end: false,
    customer: 'cus_arcops',
    items: {
      object: 'list',
      data: [
        {
          id: 'si_growth',
          object: 'subscription_item',
          billing_thresholds: null,
          created: 1,
          current_period_start: 1_700_000_000,
          current_period_end: 1_702_592_000,
          discounts: [],
          metadata: {},
          price: price(),
          quantity: 1,
          subscription: 'sub_growth',
          tax_rates: [],
        } as unknown as Stripe.SubscriptionItem,
      ],
      has_more: false,
      url: '/v1/subscription_items',
    },
    livemode: false,
    metadata: {
      arcops_site_id: '17',
      arcops_org_id: 'org_1',
      arcops_plan_code: 'growth_monthly',
    },
    status: 'active',
    ...overrides,
  } as Stripe.Subscription;
}

describe('platform billing contracts', () => {
  test('feature flags default closed and secrets are trimmed', () => {
    const config = readPlatformBillingConfig({
      ARCOPS_CHECKOUT_ENABLED: '0',
      ARCOPS_BILLING_ENFORCEMENT_ENABLED: 'false',
      ARCOPS_STRIPE_SECRET_KEY: '  sk_test_x  ',
      BETTER_AUTH_URL: 'https://arcops.cc/',
    });
    expect(config.checkoutEnabled).toBe(false);
    expect(config.enforcementEnabled).toBe(false);
    expect(config.secretKey).toBe('sk_test_x');
    expect(config.appUrl).toBe('https://arcops.cc');
  });

  test('Checkout cannot open without the webhook signing secret', () => {
    const config = readPlatformBillingConfig({
      ARCOPS_STRIPE_SECRET_KEY: 'sk_live_x',
      ARCOPS_STRIPE_PRICE_GROWTH_MONTHLY: 'price_growth',
      BETTER_AUTH_URL: 'https://arcops.cc',
    });

    expect(missingPlatformBillingConfig(config, 'checkout')).toEqual([
      'ARCOPS_STRIPE_WEBHOOK_SECRET',
    ]);
  });

  test('rejects a configured Price that is not exactly $99 USD monthly (Pro) or $39 USD monthly (Starter)', () => {
    expect(() => assertGrowthPrice(price(), 'price_growth')).not.toThrow();
    expect(() => assertGrowthPrice(price({ unit_amount: 10_000 }), 'price_growth')).toThrow(
      new PlatformBillingContractError('billing_price_contract_mismatch'),
    );
    expect(() =>
      assertStarterPrice(
        price({ id: 'price_starter', unit_amount: 3_900, unit_amount_decimal: '3900' }),
        'price_starter',
      ),
    ).not.toThrow();
    expect(() =>
      assertStarterPrice(price({ id: 'price_starter', unit_amount: 9_900 }), 'price_starter'),
    ).toThrow(new PlatformBillingContractError('billing_price_contract_mismatch'));
  });

  test('resolves Starter ($39) and Pro ($99) plan tiers from the authoritative subscription item price', () => {
    const starterSub = subscription({
      items: {
        object: 'list',
        data: [
          {
            ...subscription().items.data[0]!,
            price: price({ id: 'price_starter', unit_amount: 3_900, unit_amount_decimal: '3900' }),
          } as unknown as Stripe.SubscriptionItem,
        ],
        has_more: false,
        url: '/v1/subscription_items',
      },
    });
    expect(
      snapshotGrowthSubscription(starterSub, {
        growthMonthlyPriceId: 'price_growth',
        starterMonthlyPriceId: 'price_starter',
      }),
    ).toMatchObject({
      siteId: 17,
      orgId: 'org_1',
      planTier: 'starter',
      stripePriceId: 'price_starter',
    });

    expect(
      snapshotGrowthSubscription(subscription(), {
        growthMonthlyPriceId: 'price_growth',
        starterMonthlyPriceId: 'price_starter',
      }),
    ).toMatchObject({
      siteId: 17,
      orgId: 'org_1',
      planTier: 'pro',
      stripePriceId: 'price_growth',
    });
  });

  test('accepts only the server-authored one-item Growth subscription', () => {
    expect(snapshotGrowthSubscription(subscription(), 'price_growth')).toMatchObject({
      siteId: 17,
      orgId: 'org_1',
      stripeCustomerId: 'cus_arcops',
      stripePriceId: 'price_growth',
      status: 'active',
      trialStartedAt: null,
      trialEndsAt: null,
    });
    expect(() =>
      snapshotGrowthSubscription(subscription({ metadata: {} }), 'price_growth'),
    ).toThrow(new PlatformBillingContractError('billing_subscription_identity_invalid'));
  });

  test('treats Stripe trial timestamps as authoritative subscription access', () => {
    const now = new Date('2026-08-22T00:00:00Z');
    const trialStart = Math.floor(now.getTime() / 1_000);
    const trialEnd = trialStart + 30 * 24 * 60 * 60;
    const snapshot = snapshotGrowthSubscription(
      subscription({
        status: 'trialing',
        trial_start: trialStart,
        trial_end: trialEnd,
      }),
      'price_growth',
    );
    const entitlement = {
      subscriptionStatus: snapshot.status,
      currentPeriodEnd: snapshot.currentPeriodEnd,
      trialEndsAt: snapshot.trialEndsAt,
      graceUntil: null,
    };

    expect(snapshot.trialStartedAt).toEqual(new Date(trialStart * 1_000));
    expect(snapshot.trialEndsAt).toEqual(new Date(trialEnd * 1_000));
    expect(entitlementAccessState(entitlement, now)).toBe('trial');
    expect(
      decidePaidAction({
        action: 'execute',
        entitlement,
        enforcementEnabled: true,
        now,
      }),
    ).toMatchObject({ allowed: true, accessState: 'trial' });
  });

  test('extracts subscription IDs from every supported event shape', () => {
    expect(
      subscriptionIdFromPlatformEvent({
        type: 'checkout.session.completed',
        data: { object: { subscription: 'sub_checkout' } },
      } as Stripe.Event),
    ).toBe('sub_checkout');
    expect(
      subscriptionIdFromPlatformEvent({
        type: 'customer.subscription.updated',
        data: { object: { id: 'sub_updated' } },
      } as Stripe.Event),
    ).toBe('sub_updated');
    expect(
      subscriptionIdFromPlatformEvent({
        type: 'invoice.paid',
        data: { object: { parent: { subscription_details: { subscription: 'sub_invoice' } } } },
      } as Stripe.Event),
    ).toBe('sub_invoice');
  });

  test('grace lets an accepted task finish but blocks new coding work', () => {
    const now = new Date('2026-08-22T00:00:00Z');
    const grace = {
      subscriptionStatus: 'past_due',
      currentPeriodEnd: null,
      trialEndsAt: null,
      graceUntil: new Date('2026-08-23T00:00:00Z'),
    };
    expect(entitlementAccessState(grace, now)).toBe('grace');
    expect(
      decidePaidAction({
        action: 'execute',
        entitlement: grace,
        enforcementEnabled: true,
        now,
      }),
    ).toMatchObject({ allowed: false, errorCode: 'billing_past_due' });
    expect(
      decidePaidAction({
        action: 'continue',
        entitlement: grace,
        enforcementEnabled: true,
        now,
      }).allowed,
    ).toBe(true);
    expect(
      decidePaidAction({
        action: 'execute',
        entitlement: { ...grace, graceUntil: new Date('2026-08-21T00:00:00Z') },
        enforcementEnabled: true,
        now,
      }),
    ).toMatchObject({ allowed: false, errorCode: 'billing_past_due' });
  });

  test('discovery, existing Work completion, and rollback stay available without a subscription', () => {
    expect(
      decidePaidAction({ action: 'discover', entitlement: null, enforcementEnabled: true }).allowed,
    ).toBe(true);
    expect(
      decidePaidAction({ action: 'rollback', entitlement: null, enforcementEnabled: true }).allowed,
    ).toBe(true);
    expect(
      decidePaidAction({ action: 'continue', entitlement: null, enforcementEnabled: true }).allowed,
    ).toBe(true);
  });

  test('daily Employee cadence requires a trial, active subscription, or explicit grant', () => {
    const now = new Date('2026-08-22T00:00:00Z');
    const active = {
      subscriptionStatus: 'active',
      currentPeriodEnd: new Date('2026-09-22T00:00:00Z'),
      trialEndsAt: null,
      graceUntil: null,
    };
    const grace = {
      subscriptionStatus: 'past_due',
      currentPeriodEnd: null,
      trialEndsAt: null,
      graceUntil: new Date('2026-08-23T00:00:00Z'),
    };
    const trial = {
      subscriptionStatus: 'trialing',
      currentPeriodEnd: new Date('2026-08-29T00:00:00Z'),
      trialEndsAt: new Date('2026-08-29T00:00:00Z'),
      graceUntil: null,
    };

    expect(dailyEmployeeAccessAllowed({ entitlement: null, hasActiveGrant: false, now })).toBe(
      false,
    );
    expect(dailyEmployeeAccessAllowed({ entitlement: active, hasActiveGrant: false, now })).toBe(
      true,
    );
    expect(dailyEmployeeAccessAllowed({ entitlement: trial, hasActiveGrant: false, now })).toBe(
      true,
    );
    expect(dailyEmployeeAccessAllowed({ entitlement: grace, hasActiveGrant: false, now })).toBe(
      false,
    );
    expect(dailyEmployeeAccessAllowed({ entitlement: null, hasActiveGrant: true, now })).toBe(true);
  });

  test('a canceled or incomplete Checkout remains retryable instead of opening an empty Portal', () => {
    expect(platformBillingManagementMode(null)).toBe('checkout');
    expect(platformBillingManagementMode('none')).toBe('checkout');
    expect(platformBillingManagementMode('canceled')).toBe('checkout');
    expect(platformBillingManagementMode('incomplete_expired')).toBe('checkout');
    expect(platformBillingManagementMode('active')).toBe('portal');
    expect(platformBillingManagementMode('past_due')).toBe('portal');
    expect(platformBillingManagementMode('incomplete')).toBe('portal');
  });

  test('ARCOPS_PRODUCT_LIMIT_OVERRIDES grants override only to matching orgId while preserving defaults for others', () => {
    const env = {
      ARCOPS_PRODUCT_LIMIT_OVERRIDES: '8e83f555-213d-42eb-bf75-55c7595e6c61:25,org_second:12',
    } as NodeJS.ProcessEnv;

    expect(resolveWorkspaceTierMeta('pro', '8e83f555-213d-42eb-bf75-55c7595e6c61', env)).toEqual({
      plan_name: 'Ultra',
      plan_price_monthly_cents: 9900,
      product_limit: 25,
      weekly_limit_usd: 30,
    });
    expect(
      resolveWorkspaceTierMeta('free_trial', '8e83f555-213d-42eb-bf75-55c7595e6c61', env),
    ).toEqual({
      plan_name: 'Free',
      plan_price_monthly_cents: 0,
      product_limit: 25,
      weekly_limit_usd: 1.2,
    });
    expect(resolveWorkspaceTierMeta('starter', 'org_second', env).product_limit).toBe(12);

    // Non-matching orgs keep strict defaults: Free(1), Pro(1), Ultra(5)
    expect(resolveWorkspaceTierMeta('pro', 'org_other', env).product_limit).toBe(5);
    expect(resolveWorkspaceTierMeta('starter', 'org_other', env).product_limit).toBe(1);
    expect(resolveWorkspaceTierMeta('free_trial', 'org_other', env).product_limit).toBe(1);
  });

  test('ARCOPS_PRODUCT_LIMIT_OVERRIDES safely ignores empty and malformed entries', () => {
    expect(parseProductLimitOverrides(undefined).size).toBe(0);
    expect(parseProductLimitOverrides('').size).toBe(0);
    expect(parseProductLimitOverrides('  , , ').size).toBe(0);

    const parsed = parseProductLimitOverrides(
      ' , missing_colon, :25, org_empty:, org_nan:abc, org_zero:0, org_neg:-5, org_float:25.5, org_suffix:25px, org:extra:25, org_valid : 25 , ',
    );
    expect(Array.from(parsed.entries())).toEqual([['org_valid', 25]]);

    const env = {
      ARCOPS_PRODUCT_LIMIT_OVERRIDES: 'bad_entry,org_zero:0,org_valid:25',
    } as NodeJS.ProcessEnv;
    expect(resolveWorkspaceTierMeta('free_trial', 'bad_entry', env).product_limit).toBe(1);
    expect(resolveWorkspaceTierMeta('pro', 'org_zero', env).product_limit).toBe(5);
    expect(resolveWorkspaceTierMeta('free_trial', 'org_valid', env).product_limit).toBe(25);
  });

  test('parseComplimentaryOrgIds parses trimmed comma-separated org IDs and ignores blanks', () => {
    expect(parseComplimentaryOrgIds(undefined).size).toBe(0);
    expect(parseComplimentaryOrgIds(' , , ').size).toBe(0);
    const parsed = parseComplimentaryOrgIds(
      ' 86b78292-8ada-4259-a522-97ed0059f33c , , org_partner ',
    );
    expect(parsed.has('86b78292-8ada-4259-a522-97ed0059f33c')).toBe(true);
    expect(parsed.has('org_partner')).toBe(true);
    expect(parsed.has('org_other')).toBe(false);
  });

  test('ARCOPS_SELF_HOSTED=1 disables cloud checkout and enforcement while preserving cloud defaults when unset', () => {
    const selfHostedConfig = readPlatformBillingConfig({
      ARCOPS_SELF_HOSTED: '1',
      ARCOPS_CHECKOUT_ENABLED: '1',
      ARCOPS_BILLING_ENFORCEMENT_ENABLED: '1',
      ARCOPS_STRIPE_SECRET_KEY: 'sk_live_x',
      BETTER_AUTH_URL: 'https://selfhosted.example.com',
    });
    expect(selfHostedConfig.checkoutEnabled).toBe(false);
    expect(selfHostedConfig.enforcementEnabled).toBe(false);

    const cloudConfig = readPlatformBillingConfig({
      ARCOPS_CHECKOUT_ENABLED: '1',
      ARCOPS_BILLING_ENFORCEMENT_ENABLED: '1',
    });
    expect(cloudConfig.checkoutEnabled).toBe(true);
    expect(cloudConfig.enforcementEnabled).toBe(true);
  });
});
