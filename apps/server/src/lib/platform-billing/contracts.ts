import type Stripe from 'stripe';

export const ARCOPS_GROWTH_PLAN_CODE = 'growth_monthly' as const;
export const ARCOPS_STARTER_MONTHLY_AMOUNT_CENTS = 3_900;
export const ARCOPS_GROWTH_MONTHLY_AMOUNT_CENTS = 9_900;
export const ARCOPS_GROWTH_CURRENCY = 'usd';
export type PlatformBillingPlanTier = 'starter' | 'pro';
// The trial ends when the Site's third verified release lands or after 30
// days, whichever is first (V1 §7).
export const ARCOPS_GROWTH_TRIAL_MAX_DAYS = 30;
export const ARCOPS_GROWTH_TRIAL_FREE_DELIVERABLES = 3;
export const ARCOPS_PAST_DUE_GRACE_MS = 3 * 24 * 60 * 60 * 1_000;

// V2 Pricing & Managed Tool Credits (strictly opt-in behind ARCOPS_BILLING_V2=1).
export const ARCOPS_V2_PLAN_CODE = 'cloud_v2_monthly' as const;
export const ARCOPS_V2_TRIAL_DAYS = 0;
export const ARCOPS_CLOUD_FREE_EVENTS_LIMIT = 25_000;
export const ARCOPS_CLOUD_FREE_PRODUCT_LIMIT = 1;
export const ARCOPS_CLOUD_FREE_MEMBER_LIMIT = 1;
export const ARCOPS_STARTER_V2_MONTHLY_AMOUNT_CENTS = 1_900;
export const ARCOPS_STARTER_V2_LEGACY_MONTHLY_AMOUNT_CENTS = 2_900;
export const ARCOPS_STARTER_V2_ANNUAL_MONTHLY_AMOUNT_CENTS = 1_500;
export const ARCOPS_STARTER_V2_ANNUAL_AMOUNT_CENTS = 18_000;
export const ARCOPS_GROWTH_V2_MONTHLY_AMOUNT_CENTS = 4_900;
export const ARCOPS_GROWTH_V2_ANNUAL_MONTHLY_AMOUNT_CENTS = 3_900;
export const ARCOPS_GROWTH_V2_ANNUAL_AMOUNT_CENTS = 46_800;
export const ARCOPS_STUDIO_V2_MONTHLY_AMOUNT_CENTS = 9_900;
export const ARCOPS_STUDIO_V2_ANNUAL_MONTHLY_AMOUNT_CENTS = 7_900;
export const ARCOPS_STUDIO_V2_ANNUAL_AMOUNT_CENTS = 94_800;
export type PlatformBillingInterval = 'month' | 'year';
export const ARCOPS_STARTER_V2_PRODUCT_LIMIT = 3;
export const ARCOPS_GROWTH_V2_PRODUCT_LIMIT = 10;
export const ARCOPS_STUDIO_V2_PRODUCT_LIMIT = 30;
export const ARCOPS_STARTER_V2_BUNDLED_CREDITS_CENTS = 500;
export const ARCOPS_GROWTH_V2_BUNDLED_CREDITS_CENTS = 1_500;
export const ARCOPS_STUDIO_V2_BUNDLED_CREDITS_CENTS = 3_500;
export const ARCOPS_V2_TOOL_CREDIT_PACK_DOLLARS = [10, 25, 100] as const;
export const ARCOPS_V2_TOOL_CREDIT_PACK_CENTS = [1_000, 2_500, 10_000] as const;
export const ARCOPS_LEGACY_TOPUP_DOLLARS = [5, 20, 50, 100] as const;
export type ToolCreditPackDollarsV2 = (typeof ARCOPS_V2_TOOL_CREDIT_PACK_DOLLARS)[number];
export type PlatformBillingV2PlanTier = 'starter_v2' | 'growth_v2' | 'studio_v2';
export type PlatformBillingAnyPlanTier = PlatformBillingPlanTier | PlatformBillingV2PlanTier;
export type WorkspacePlanTierV2 = 'cloud_free' | 'starter_v2' | 'growth_v2' | 'studio_v2';

export const PLATFORM_BILLING_EVENT_TYPES = new Set<string>([
  'checkout.session.completed',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.paid',
  'invoice.payment_failed',
]);

export interface PlatformBillingConfig {
  checkoutEnabled: boolean;
  enforcementEnabled: boolean;
  automaticTaxEnabled: boolean;
  expectedLivemode: boolean;
  secretKey: string | null;
  webhookSecret: string | null;
  growthMonthlyPriceId: string | null;
  starterMonthlyPriceId?: string | null;
  appUrl: string | null;
  billingV2Enabled?: boolean;
  starterV2MonthlyPriceId?: string | null;
  starterV2AnnualPriceId?: string | null;
  legacyStarterV2MonthlyPriceIds?: readonly string[];
  growthV2MonthlyPriceId?: string | null;
  growthV2AnnualPriceId?: string | null;
  studioV2MonthlyPriceId?: string | null;
  studioV2AnnualPriceId?: string | null;
  legacyStudioV2MonthlyPriceIds?: readonly string[];
}

function enabled(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

function secret(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function normalizedAppUrl(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === 'localhost')) {
      return null;
    }
    return url.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

export function readBillingV2Enabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return enabled(env.ARCOPS_BILLING_V2);
}

function parsePriceIdList(value: string | undefined): string[] {
  if (!value) return [];
  return Array.from(
    new Set(
      value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  );
}

export function readPlatformBillingConfig(
  env: NodeJS.ProcessEnv = process.env,
): PlatformBillingConfig {
  const selfHostedRaw = env.ARCOPS_SELF_HOSTED?.trim().toLowerCase();
  const selfHosted = selfHostedRaw === '1' || selfHostedRaw === 'true';
  const billingV2Enabled = readBillingV2Enabled(env);
  return {
    checkoutEnabled: selfHosted ? false : enabled(env.ARCOPS_CHECKOUT_ENABLED),
    enforcementEnabled: selfHosted ? false : enabled(env.ARCOPS_BILLING_ENFORCEMENT_ENABLED),
    automaticTaxEnabled: enabled(env.ARCOPS_STRIPE_AUTOMATIC_TAX_ENABLED),
    expectedLivemode: enabled(env.ARCOPS_STRIPE_LIVEMODE),
    secretKey: secret(env.ARCOPS_STRIPE_SECRET_KEY),
    webhookSecret: secret(env.ARCOPS_STRIPE_WEBHOOK_SECRET),
    growthMonthlyPriceId: secret(env.ARCOPS_STRIPE_PRICE_GROWTH_MONTHLY),
    starterMonthlyPriceId: secret(env.ARCOPS_STRIPE_PRICE_STARTER_MONTHLY),
    appUrl: normalizedAppUrl(env.BETTER_AUTH_URL),
    billingV2Enabled,
    starterV2MonthlyPriceId: secret(env.ARCOPS_STRIPE_PRICE_STARTER_V2_MONTHLY),
    starterV2AnnualPriceId: secret(env.ARCOPS_STRIPE_PRICE_STARTER_V2_ANNUAL),
    legacyStarterV2MonthlyPriceIds: parsePriceIdList(
      env.ARCOPS_STRIPE_PRICE_STARTER_V2_LEGACY_MONTHLY,
    ),
    growthV2MonthlyPriceId: secret(env.ARCOPS_STRIPE_PRICE_GROWTH_V2_MONTHLY),
    growthV2AnnualPriceId: secret(env.ARCOPS_STRIPE_PRICE_GROWTH_V2_ANNUAL),
    studioV2MonthlyPriceId: secret(env.ARCOPS_STRIPE_PRICE_STUDIO_V2_MONTHLY),
    studioV2AnnualPriceId: secret(env.ARCOPS_STRIPE_PRICE_STUDIO_V2_ANNUAL),
    legacyStudioV2MonthlyPriceIds: parsePriceIdList(
      env.ARCOPS_STRIPE_PRICE_STUDIO_V2_LEGACY_MONTHLY,
    ),
  };
}

export function resolveLegacyStarterV2MonthlyPriceIds(config: PlatformBillingConfig): string[] {
  const ids = new Set(config.legacyStarterV2MonthlyPriceIds ?? []);
  if (config.starterMonthlyPriceId) ids.add(config.starterMonthlyPriceId);
  return [...ids];
}

export function resolveLegacyStudioV2MonthlyPriceIds(config: PlatformBillingConfig): string[] {
  const ids = new Set(config.legacyStudioV2MonthlyPriceIds ?? []);
  if (config.growthMonthlyPriceId) ids.add(config.growthMonthlyPriceId);
  return [...ids];
}

export function addUtcMonthsClamped(anchor: Date, months: number): Date {
  const year = anchor.getUTCFullYear();
  const month = anchor.getUTCMonth() + months;
  const day = anchor.getUTCDate();
  const lastDayOfTargetMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, lastDayOfTargetMonth);
  return new Date(
    Date.UTC(
      year,
      month,
      clampedDay,
      anchor.getUTCHours(),
      anchor.getUTCMinutes(),
      anchor.getUTCSeconds(),
      anchor.getUTCMilliseconds(),
    ),
  );
}

/**
 * Returns every monthly bundled Tool Credit cycle start due up to `now` for
 * the active subscription billing period. Monthly subscriptions emit 1 cycle
 * per period; annual subscriptions emit 1 cycle per elapsed UTC month anchored
 * to `currentPeriodStart` (capped at 12 and strictly before `currentPeriodEnd`).
 */
export function dueV2BundledCreditCycles(input: {
  billingInterval: PlatformBillingInterval;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  now: Date;
}): Date[] {
  if (input.billingInterval === 'month') {
    return [input.currentPeriodStart];
  }
  const cycles: Date[] = [];
  for (let monthIndex = 0; monthIndex < 12; monthIndex += 1) {
    const cycleStart =
      monthIndex === 0
        ? input.currentPeriodStart
        : addUtcMonthsClamped(input.currentPeriodStart, monthIndex);
    if (cycleStart >= input.currentPeriodEnd) break;
    if (monthIndex > 0 && cycleStart > input.now) break;
    cycles.push(cycleStart);
  }
  return cycles;
}

export function resolvePlatformV2TierAndIntervalFromPriceId(
  config: PlatformBillingConfig,
  stripePriceId: string | null | undefined,
): {
  planTier: PlatformBillingV2PlanTier;
  interval: PlatformBillingInterval;
  legacyGrandfathered: boolean;
} | null {
  if (!stripePriceId) return null;
  if (config.studioV2MonthlyPriceId && stripePriceId === config.studioV2MonthlyPriceId) {
    return { planTier: 'studio_v2', interval: 'month', legacyGrandfathered: false };
  }
  if (config.studioV2AnnualPriceId && stripePriceId === config.studioV2AnnualPriceId) {
    return { planTier: 'studio_v2', interval: 'year', legacyGrandfathered: false };
  }
  if (config.growthV2MonthlyPriceId && stripePriceId === config.growthV2MonthlyPriceId) {
    return { planTier: 'growth_v2', interval: 'month', legacyGrandfathered: false };
  }
  if (config.growthV2AnnualPriceId && stripePriceId === config.growthV2AnnualPriceId) {
    return { planTier: 'growth_v2', interval: 'year', legacyGrandfathered: false };
  }
  if (config.starterV2MonthlyPriceId && stripePriceId === config.starterV2MonthlyPriceId) {
    return { planTier: 'starter_v2', interval: 'month', legacyGrandfathered: false };
  }
  if (config.starterV2AnnualPriceId && stripePriceId === config.starterV2AnnualPriceId) {
    return { planTier: 'starter_v2', interval: 'year', legacyGrandfathered: false };
  }
  if (resolveLegacyStudioV2MonthlyPriceIds(config).includes(stripePriceId)) {
    return { planTier: 'studio_v2', interval: 'month', legacyGrandfathered: true };
  }
  if (resolveLegacyStarterV2MonthlyPriceIds(config).includes(stripePriceId)) {
    return { planTier: 'starter_v2', interval: 'month', legacyGrandfathered: true };
  }
  return null;
}

export type PlatformBillingCapability =
  | 'checkout'
  | 'portal'
  | 'webhook'
  | 'reconcile'
  | 'enforcement';

export function missingPlatformBillingConfig(
  config: PlatformBillingConfig,
  capability: PlatformBillingCapability,
): string[] {
  const missing: string[] = [];
  if (!config.secretKey && capability !== 'enforcement') missing.push('ARCOPS_STRIPE_SECRET_KEY');
  if (capability === 'checkout' || capability === 'webhook' || capability === 'reconcile') {
    if (config.billingV2Enabled) {
      if (!config.starterV2MonthlyPriceId) missing.push('ARCOPS_STRIPE_PRICE_STARTER_V2_MONTHLY');
      if (!config.starterV2AnnualPriceId) missing.push('ARCOPS_STRIPE_PRICE_STARTER_V2_ANNUAL');
      if (!config.growthV2MonthlyPriceId) missing.push('ARCOPS_STRIPE_PRICE_GROWTH_V2_MONTHLY');
      if (!config.growthV2AnnualPriceId) missing.push('ARCOPS_STRIPE_PRICE_GROWTH_V2_ANNUAL');
      if (!config.studioV2MonthlyPriceId) missing.push('ARCOPS_STRIPE_PRICE_STUDIO_V2_MONTHLY');
      if (!config.studioV2AnnualPriceId) missing.push('ARCOPS_STRIPE_PRICE_STUDIO_V2_ANNUAL');
    } else if (!config.growthMonthlyPriceId) {
      missing.push('ARCOPS_STRIPE_PRICE_GROWTH_MONTHLY');
    }
  }
  if (!config.webhookSecret && (capability === 'checkout' || capability === 'webhook')) {
    missing.push('ARCOPS_STRIPE_WEBHOOK_SECRET');
  }
  if (!config.appUrl && (capability === 'checkout' || capability === 'portal')) {
    missing.push('BETTER_AUTH_URL');
  }
  return missing;
}

export class PlatformBillingContractError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = 'PlatformBillingContractError';
  }
}

function providerId(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value;
  if (value && typeof value === 'object' && 'id' in value) {
    const id = (value as { id?: unknown }).id;
    return typeof id === 'string' && id.length > 0 ? id : null;
  }
  return null;
}

export function assertStarterPrice(price: Stripe.Price, expectedPriceId: string): void {
  if (
    price.id !== expectedPriceId ||
    !price.active ||
    price.type !== 'recurring' ||
    price.unit_amount !== ARCOPS_STARTER_MONTHLY_AMOUNT_CENTS ||
    price.currency !== ARCOPS_GROWTH_CURRENCY ||
    price.recurring?.interval !== 'month' ||
    price.recurring.interval_count !== 1
  ) {
    throw new PlatformBillingContractError('billing_price_contract_mismatch');
  }
}

export function assertGrowthPrice(price: Stripe.Price, expectedPriceId: string): void {
  if (
    price.id !== expectedPriceId ||
    !price.active ||
    price.type !== 'recurring' ||
    price.unit_amount !== ARCOPS_GROWTH_MONTHLY_AMOUNT_CENTS ||
    price.currency !== ARCOPS_GROWTH_CURRENCY ||
    price.recurring?.interval !== 'month' ||
    price.recurring.interval_count !== 1
  ) {
    throw new PlatformBillingContractError('billing_price_contract_mismatch');
  }
}

export function assertPlatformPlanPrice(
  price: Stripe.Price,
  planTier: PlatformBillingPlanTier,
  expectedPriceId: string,
): void {
  if (planTier === 'starter') {
    assertStarterPrice(price, expectedPriceId);
    return;
  }
  assertGrowthPrice(price, expectedPriceId);
}

function assertV2RecurringUsdPrice(
  price: Stripe.Price,
  expectedPriceId: string,
  expectedAmountCents: number,
  expectedInterval: PlatformBillingInterval,
): void {
  if (
    price.id !== expectedPriceId ||
    !price.active ||
    price.type !== 'recurring' ||
    price.unit_amount !== expectedAmountCents ||
    price.currency !== ARCOPS_GROWTH_CURRENCY ||
    price.recurring?.interval !== expectedInterval ||
    price.recurring.interval_count !== 1
  ) {
    throw new PlatformBillingContractError('billing_price_contract_mismatch');
  }
}

export function assertStarterV2Price(
  price: Stripe.Price,
  expectedPriceId: string,
  interval: PlatformBillingInterval = 'month',
): void {
  assertV2RecurringUsdPrice(
    price,
    expectedPriceId,
    interval === 'year'
      ? ARCOPS_STARTER_V2_ANNUAL_AMOUNT_CENTS
      : ARCOPS_STARTER_V2_MONTHLY_AMOUNT_CENTS,
    interval,
  );
}

export function assertGrowthV2Price(
  price: Stripe.Price,
  expectedPriceId: string,
  interval: PlatformBillingInterval = 'month',
): void {
  assertV2RecurringUsdPrice(
    price,
    expectedPriceId,
    interval === 'year'
      ? ARCOPS_GROWTH_V2_ANNUAL_AMOUNT_CENTS
      : ARCOPS_GROWTH_V2_MONTHLY_AMOUNT_CENTS,
    interval,
  );
}

export function assertStudioV2Price(
  price: Stripe.Price,
  expectedPriceId: string,
  interval: PlatformBillingInterval = 'month',
): void {
  assertV2RecurringUsdPrice(
    price,
    expectedPriceId,
    interval === 'year'
      ? ARCOPS_STUDIO_V2_ANNUAL_AMOUNT_CENTS
      : ARCOPS_STUDIO_V2_MONTHLY_AMOUNT_CENTS,
    interval,
  );
}

export function assertPlatformV2PlanPrice(
  price: Stripe.Price,
  planTier: PlatformBillingV2PlanTier,
  expectedPriceId: string,
  interval: PlatformBillingInterval = 'month',
): void {
  if (planTier === 'starter_v2') {
    assertStarterV2Price(price, expectedPriceId, interval);
    return;
  }
  if (planTier === 'growth_v2') {
    assertGrowthV2Price(price, expectedPriceId, interval);
    return;
  }
  assertStudioV2Price(price, expectedPriceId, interval);
}

export interface PlatformV2SubscriptionSnapshot {
  siteId: number;
  orgId: string;
  planCode: typeof ARCOPS_V2_PLAN_CODE;
  planTier: PlatformBillingV2PlanTier;
  billingInterval: PlatformBillingInterval;
  stripeSubscriptionId: string;
  stripeCustomerId: string;
  stripePriceId: string;
  unitAmountCents: number;
  status: Stripe.Subscription.Status;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  trialStartedAt: Date | null;
  trialEndsAt: Date | null;
  cancelAtPeriodEnd: boolean;
  livemode: boolean;
}

export function snapshotPlatformV2Subscription(
  subscription: Stripe.Subscription,
  expected: {
    starterV2MonthlyPriceId: string;
    starterV2AnnualPriceId?: string | null;
    legacyStarterV2MonthlyPriceIds?: readonly string[];
    growthV2MonthlyPriceId: string;
    growthV2AnnualPriceId?: string | null;
    studioV2MonthlyPriceId: string;
    studioV2AnnualPriceId?: string | null;
    legacyStudioV2MonthlyPriceIds?: readonly string[];
  },
): PlatformV2SubscriptionSnapshot {
  const siteId = Number(subscription.metadata.arcops_site_id);
  const orgId = subscription.metadata.arcops_org_id;
  const planCode = subscription.metadata.arcops_plan_code;
  const customerId = providerId(subscription.customer);
  const item = subscription.items.data[0];

  if (
    !Number.isInteger(siteId) ||
    siteId <= 0 ||
    typeof orgId !== 'string' ||
    orgId.length === 0 ||
    (planCode !== ARCOPS_V2_PLAN_CODE && planCode !== ARCOPS_GROWTH_PLAN_CODE) ||
    !customerId ||
    subscription.items.data.length !== 1 ||
    !item ||
    item.quantity !== 1
  ) {
    throw new PlatformBillingContractError('billing_subscription_identity_invalid');
  }

  let planTier: PlatformBillingV2PlanTier;
  let billingInterval: PlatformBillingInterval = 'month';
  const legacyStarterIds = new Set(expected.legacyStarterV2MonthlyPriceIds ?? []);
  const legacyStudioIds = new Set(expected.legacyStudioV2MonthlyPriceIds ?? []);
  if (item.price.id === expected.starterV2MonthlyPriceId) {
    assertStarterV2Price(item.price, expected.starterV2MonthlyPriceId, 'month');
    planTier = 'starter_v2';
    billingInterval = 'month';
  } else if (expected.starterV2AnnualPriceId && item.price.id === expected.starterV2AnnualPriceId) {
    assertStarterV2Price(item.price, expected.starterV2AnnualPriceId, 'year');
    planTier = 'starter_v2';
    billingInterval = 'year';
  } else if (legacyStarterIds.has(item.price.id)) {
    if (
      item.price.type !== 'recurring' ||
      item.price.currency !== ARCOPS_GROWTH_CURRENCY ||
      item.price.recurring?.interval !== 'month' ||
      item.price.recurring.interval_count !== 1 ||
      (item.price.unit_amount !== ARCOPS_STARTER_V2_MONTHLY_AMOUNT_CENTS &&
        item.price.unit_amount !== ARCOPS_STARTER_V2_LEGACY_MONTHLY_AMOUNT_CENTS &&
        item.price.unit_amount !== ARCOPS_STARTER_MONTHLY_AMOUNT_CENTS)
    ) {
      throw new PlatformBillingContractError('billing_price_contract_mismatch');
    }
    planTier = 'starter_v2';
    billingInterval = 'month';
  } else if (item.price.id === expected.growthV2MonthlyPriceId) {
    assertGrowthV2Price(item.price, expected.growthV2MonthlyPriceId, 'month');
    planTier = 'growth_v2';
    billingInterval = 'month';
  } else if (expected.growthV2AnnualPriceId && item.price.id === expected.growthV2AnnualPriceId) {
    assertGrowthV2Price(item.price, expected.growthV2AnnualPriceId, 'year');
    planTier = 'growth_v2';
    billingInterval = 'year';
  } else if (item.price.id === expected.studioV2MonthlyPriceId) {
    assertStudioV2Price(item.price, expected.studioV2MonthlyPriceId, 'month');
    planTier = 'studio_v2';
    billingInterval = 'month';
  } else if (expected.studioV2AnnualPriceId && item.price.id === expected.studioV2AnnualPriceId) {
    assertStudioV2Price(item.price, expected.studioV2AnnualPriceId, 'year');
    planTier = 'studio_v2';
    billingInterval = 'year';
  } else if (legacyStudioIds.has(item.price.id)) {
    if (
      item.price.type !== 'recurring' ||
      item.price.currency !== ARCOPS_GROWTH_CURRENCY ||
      item.price.recurring?.interval !== 'month' ||
      item.price.recurring.interval_count !== 1 ||
      item.price.unit_amount !== ARCOPS_STUDIO_V2_MONTHLY_AMOUNT_CENTS
    ) {
      throw new PlatformBillingContractError('billing_price_contract_mismatch');
    }
    planTier = 'studio_v2';
    billingInterval = 'month';
  } else {
    throw new PlatformBillingContractError('billing_price_contract_mismatch');
  }

  if (item.price.livemode !== subscription.livemode) {
    throw new PlatformBillingContractError('billing_livemode_mismatch');
  }
  if (!Number.isFinite(item.current_period_start) || !Number.isFinite(item.current_period_end)) {
    throw new PlatformBillingContractError('billing_subscription_period_invalid');
  }

  const currentPeriodStart = new Date(item.current_period_start * 1_000);
  const currentPeriodEnd = new Date(item.current_period_end * 1_000);
  const trialStartedAt = Number.isFinite(subscription.trial_start)
    ? new Date(subscription.trial_start! * 1_000)
    : null;
  const trialEndsAt = Number.isFinite(subscription.trial_end)
    ? new Date(subscription.trial_end! * 1_000)
    : null;
  if (
    Number.isNaN(currentPeriodStart.getTime()) ||
    Number.isNaN(currentPeriodEnd.getTime()) ||
    currentPeriodEnd <= currentPeriodStart ||
    (trialStartedAt === null) !== (trialEndsAt === null) ||
    (trialStartedAt !== null &&
      (Number.isNaN(trialStartedAt.getTime()) ||
        Number.isNaN(trialEndsAt!.getTime()) ||
        trialEndsAt! <= trialStartedAt)) ||
    (subscription.status === 'trialing' && trialEndsAt === null)
  ) {
    throw new PlatformBillingContractError('billing_subscription_period_invalid');
  }

  return {
    siteId,
    orgId,
    planCode: ARCOPS_V2_PLAN_CODE,
    planTier,
    billingInterval,
    stripeSubscriptionId: subscription.id,
    stripeCustomerId: customerId,
    stripePriceId: item.price.id,
    unitAmountCents: item.price.unit_amount ?? 0,
    status: subscription.status,
    currentPeriodStart,
    currentPeriodEnd,
    trialStartedAt,
    trialEndsAt,
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
    livemode: subscription.livemode,
  };
}

export interface PlatformSubscriptionSnapshot {
  siteId: number;
  orgId: string;
  planCode: typeof ARCOPS_GROWTH_PLAN_CODE;
  planTier: PlatformBillingPlanTier;
  stripeSubscriptionId: string;
  stripeCustomerId: string;
  stripePriceId: string;
  status: Stripe.Subscription.Status;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  trialStartedAt: Date | null;
  trialEndsAt: Date | null;
  cancelAtPeriodEnd: boolean;
  livemode: boolean;
}

export function snapshotGrowthSubscription(
  subscription: Stripe.Subscription,
  expectedPriceIds:
    | string
    | {
        growthMonthlyPriceId: string;
        starterMonthlyPriceId?: string | null;
      },
): PlatformSubscriptionSnapshot {
  const siteId = Number(subscription.metadata.arcops_site_id);
  const orgId = subscription.metadata.arcops_org_id;
  const planCode = subscription.metadata.arcops_plan_code;
  const customerId = providerId(subscription.customer);
  const item = subscription.items.data[0];

  if (
    !Number.isInteger(siteId) ||
    siteId <= 0 ||
    typeof orgId !== 'string' ||
    orgId.length === 0 ||
    planCode !== ARCOPS_GROWTH_PLAN_CODE ||
    !customerId ||
    subscription.items.data.length !== 1 ||
    !item ||
    item.quantity !== 1
  ) {
    throw new PlatformBillingContractError('billing_subscription_identity_invalid');
  }

  const growthPriceId =
    typeof expectedPriceIds === 'string' ? expectedPriceIds : expectedPriceIds.growthMonthlyPriceId;
  const starterPriceId =
    typeof expectedPriceIds === 'string' ? null : (expectedPriceIds.starterMonthlyPriceId ?? null);

  let planTier: PlatformBillingPlanTier = 'pro';
  if (starterPriceId && item.price.id === starterPriceId) {
    assertStarterPrice(item.price, starterPriceId);
    planTier = 'starter';
  } else {
    assertGrowthPrice(item.price, growthPriceId);
    planTier = 'pro';
  }

  if (item.price.livemode !== subscription.livemode) {
    throw new PlatformBillingContractError('billing_livemode_mismatch');
  }
  if (!Number.isFinite(item.current_period_start) || !Number.isFinite(item.current_period_end)) {
    throw new PlatformBillingContractError('billing_subscription_period_invalid');
  }

  const currentPeriodStart = new Date(item.current_period_start * 1_000);
  const currentPeriodEnd = new Date(item.current_period_end * 1_000);
  const trialStartedAt = Number.isFinite(subscription.trial_start)
    ? new Date(subscription.trial_start! * 1_000)
    : null;
  const trialEndsAt = Number.isFinite(subscription.trial_end)
    ? new Date(subscription.trial_end! * 1_000)
    : null;
  if (
    Number.isNaN(currentPeriodStart.getTime()) ||
    Number.isNaN(currentPeriodEnd.getTime()) ||
    currentPeriodEnd <= currentPeriodStart ||
    (trialStartedAt === null) !== (trialEndsAt === null) ||
    (trialStartedAt !== null &&
      (Number.isNaN(trialStartedAt.getTime()) ||
        Number.isNaN(trialEndsAt!.getTime()) ||
        trialEndsAt! <= trialStartedAt)) ||
    (subscription.status === 'trialing' && trialEndsAt === null)
  ) {
    throw new PlatformBillingContractError('billing_subscription_period_invalid');
  }

  return {
    siteId,
    orgId,
    planCode: ARCOPS_GROWTH_PLAN_CODE,
    planTier,
    stripeSubscriptionId: subscription.id,
    stripeCustomerId: customerId,
    stripePriceId: item.price.id,
    status: subscription.status,
    currentPeriodStart,
    currentPeriodEnd,
    trialStartedAt,
    trialEndsAt,
    cancelAtPeriodEnd: subscription.cancel_at_period_end,
    livemode: subscription.livemode,
  };
}

export function subscriptionIdFromPlatformEvent(event: Stripe.Event): string | null {
  const object = event.data.object as unknown as Record<string, unknown>;
  if (event.type === 'checkout.session.completed') {
    return providerId(object.subscription);
  }
  if (event.type.startsWith('customer.subscription.')) {
    return providerId(object);
  }
  if (event.type === 'invoice.paid' || event.type === 'invoice.payment_failed') {
    const parent = object.parent;
    if (!parent || typeof parent !== 'object') return null;
    const subscriptionDetails = (parent as Record<string, unknown>).subscription_details;
    if (!subscriptionDetails || typeof subscriptionDetails !== 'object') return null;
    return providerId((subscriptionDetails as Record<string, unknown>).subscription);
  }
  return null;
}

export interface EntitlementAccessInput {
  subscriptionStatus: string;
  currentPeriodEnd: Date | null;
  trialEndsAt: Date | null;
  graceUntil: Date | null;
}

export type EntitlementAccessState = 'trial' | 'active' | 'grace' | 'required' | 'past_due';

export function entitlementAccessState(
  entitlement: EntitlementAccessInput | null,
  now: Date = new Date(),
): EntitlementAccessState {
  if (!entitlement) return 'required';
  if (
    entitlement.subscriptionStatus === 'trialing' &&
    entitlement.trialEndsAt &&
    entitlement.trialEndsAt > now
  ) {
    return 'trial';
  }
  if (
    entitlement.subscriptionStatus === 'active' &&
    entitlement.currentPeriodEnd &&
    entitlement.currentPeriodEnd > now
  ) {
    return 'active';
  }
  if (
    entitlement.subscriptionStatus === 'past_due' &&
    entitlement.graceUntil &&
    entitlement.graceUntil > now
  ) {
    return 'grace';
  }
  if (entitlement.subscriptionStatus === 'past_due') return 'past_due';
  return 'required';
}

export type PaidAction = 'discover' | 'execute' | 'continue' | 'rollback';

export function platformBillingManagementMode(
  subscriptionStatus: string | null | undefined,
): 'checkout' | 'portal' {
  return subscriptionStatus &&
    !['none', 'canceled', 'incomplete_expired'].includes(subscriptionStatus)
    ? 'portal'
    : 'checkout';
}

export interface PaidActionDecision {
  allowed: boolean;
  accessState: EntitlementAccessState;
  errorCode: 'subscription_required' | 'billing_past_due' | null;
}

export function decidePaidAction(input: {
  action: PaidAction;
  entitlement: EntitlementAccessInput | null;
  enforcementEnabled: boolean;
  now?: Date;
}): PaidActionDecision {
  const accessState = entitlementAccessState(input.entitlement, input.now);
  // Billing starts new Work; it never holds an already-started change hostage.
  // Review, publish, production verification, and rollback are all `continue`.
  if (
    !input.enforcementEnabled ||
    input.action === 'discover' ||
    input.action === 'continue' ||
    input.action === 'rollback'
  ) {
    return { allowed: true, accessState, errorCode: null };
  }
  if (accessState === 'trial' || accessState === 'active') {
    return { allowed: true, accessState, errorCode: null };
  }
  return {
    allowed: false,
    accessState,
    errorCode:
      accessState === 'past_due' || accessState === 'grace'
        ? 'billing_past_due'
        : 'subscription_required',
  };
}

export type WorkspacePlanTier = 'free_trial' | 'starter' | 'pro';

export interface WorkspaceTierMeta {
  plan_name: 'Free' | 'Pro' | 'Ultra';
  plan_price_monthly_cents: number;
  product_limit: number;
  weekly_limit_usd: number;
}

/** Parse `orgId1:25,orgId2:25` override entries into a map, ignoring empty or malformed entries. */
export function parseProductLimitOverrides(raw: string | undefined): Map<string, number> {
  const overrides = new Map<string, number>();
  if (!raw) return overrides;
  for (const segment of raw.split(',')) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(':');
    if (parts.length !== 2) continue;
    const orgId = parts[0].trim();
    const limitRaw = parts[1].trim();
    if (!orgId || !/^\d+$/.test(limitRaw)) continue;
    const limit = Number(limitRaw);
    if (!Number.isSafeInteger(limit) || limit <= 0) continue;
    overrides.set(orgId, limit);
  }
  return overrides;
}

/** Parse comma-separated complimentary org IDs from `ARCOPS_COMPLIMENTARY_ORG_IDS`. */
export function parseComplimentaryOrgIds(raw: string | undefined): Set<string> {
  const orgIds = new Set<string>();
  if (!raw) return orgIds;
  for (const segment of raw.split(',')) {
    const trimmed = segment.trim();
    if (trimmed) orgIds.add(trimmed);
  }
  return orgIds;
}

/** Resolve workspace tier metadata, applying any single-org product limit override from `ARCOPS_PRODUCT_LIMIT_OVERRIDES`. */
export function resolveWorkspaceTierMeta(
  planTier: WorkspacePlanTier,
  orgId: string,
  env: NodeJS.ProcessEnv = process.env,
): WorkspaceTierMeta {
  const base: WorkspaceTierMeta =
    planTier === 'pro'
      ? {
          plan_name: 'Ultra',
          plan_price_monthly_cents: 9900,
          product_limit: 5,
          weekly_limit_usd: 30,
        }
      : planTier === 'starter'
        ? {
            plan_name: 'Pro',
            plan_price_monthly_cents: 3900,
            product_limit: 1,
            weekly_limit_usd: 6,
          }
        : {
            plan_name: 'Free',
            plan_price_monthly_cents: 0,
            product_limit: 1,
            weekly_limit_usd: 1.2,
          };

  const override = parseProductLimitOverrides(env.ARCOPS_PRODUCT_LIMIT_OVERRIDES).get(orgId);
  if (override !== undefined) {
    return { ...base, product_limit: override };
  }
  return base;
}

// Daily Employee cadence is a paid product capability, not a rollout flag.
// Checkout/enforcement can be disabled to roll back the billing UI without
// authorizing autonomous provider/model spend for every Product.
export function dailyEmployeeAccessAllowed(input: {
  entitlement: EntitlementAccessInput | null;
  hasActiveGrant: boolean;
  now?: Date;
}): boolean {
  return (
    input.hasActiveGrant ||
    decidePaidAction({
      action: 'execute',
      entitlement: input.entitlement,
      enforcementEnabled: true,
      now: input.now,
    }).allowed
  );
}

export interface WorkspaceTierMetaV2 {
  plan_tier: WorkspacePlanTierV2;
  plan_name: 'Cloud Free' | 'Starter' | 'Growth' | 'Studio';
  plan_price_monthly_cents: number;
  plan_price_annual_monthly_cents: number;
  product_limit: number;
  member_limit: number | null;
  events_limit_monthly: number | null;
  bundled_tool_credits_cents: number;
  trial_days: number;
  unlimited_team_members: boolean;
  outbound_support_enabled: boolean;
  cli_mcp_daemon_included: boolean;
  builtin_seo_authority_included: true;
  per_product_agent_isolation: boolean;
  team_alerts_included: boolean;
  permanent_free_cloud_tier: true;
}

/** Resolve V2 workspace tier metadata (opt-in behind ARCOPS_BILLING_V2=1), applying product limit overrides. */
export function resolveWorkspaceV2TierMeta(
  planTier: WorkspacePlanTierV2,
  orgId: string,
  env: NodeJS.ProcessEnv = process.env,
): WorkspaceTierMetaV2 {
  const base: WorkspaceTierMetaV2 =
    planTier === 'studio_v2'
      ? {
          plan_tier: 'studio_v2',
          plan_name: 'Studio',
          plan_price_monthly_cents: ARCOPS_STUDIO_V2_MONTHLY_AMOUNT_CENTS,
          plan_price_annual_monthly_cents: ARCOPS_STUDIO_V2_ANNUAL_MONTHLY_AMOUNT_CENTS,
          product_limit: ARCOPS_STUDIO_V2_PRODUCT_LIMIT,
          member_limit: null,
          events_limit_monthly: null,
          bundled_tool_credits_cents: ARCOPS_STUDIO_V2_BUNDLED_CREDITS_CENTS,
          trial_days: ARCOPS_V2_TRIAL_DAYS,
          unlimited_team_members: true,
          outbound_support_enabled: true,
          cli_mcp_daemon_included: true,
          builtin_seo_authority_included: true,
          per_product_agent_isolation: true,
          team_alerts_included: true,
          permanent_free_cloud_tier: true,
        }
      : planTier === 'growth_v2'
        ? {
            plan_tier: 'growth_v2',
            plan_name: 'Growth',
            plan_price_monthly_cents: ARCOPS_GROWTH_V2_MONTHLY_AMOUNT_CENTS,
            plan_price_annual_monthly_cents: ARCOPS_GROWTH_V2_ANNUAL_MONTHLY_AMOUNT_CENTS,
            product_limit: ARCOPS_GROWTH_V2_PRODUCT_LIMIT,
            member_limit: null,
            events_limit_monthly: null,
            bundled_tool_credits_cents: ARCOPS_GROWTH_V2_BUNDLED_CREDITS_CENTS,
            trial_days: ARCOPS_V2_TRIAL_DAYS,
            unlimited_team_members: true,
            outbound_support_enabled: true,
            cli_mcp_daemon_included: true,
            builtin_seo_authority_included: true,
            per_product_agent_isolation: true,
            team_alerts_included: true,
            permanent_free_cloud_tier: true,
          }
        : planTier === 'starter_v2'
          ? {
              plan_tier: 'starter_v2',
              plan_name: 'Starter',
              plan_price_monthly_cents: ARCOPS_STARTER_V2_MONTHLY_AMOUNT_CENTS,
              plan_price_annual_monthly_cents: ARCOPS_STARTER_V2_ANNUAL_MONTHLY_AMOUNT_CENTS,
              product_limit: ARCOPS_STARTER_V2_PRODUCT_LIMIT,
              member_limit: null,
              events_limit_monthly: null,
              bundled_tool_credits_cents: ARCOPS_STARTER_V2_BUNDLED_CREDITS_CENTS,
              trial_days: ARCOPS_V2_TRIAL_DAYS,
              unlimited_team_members: true,
              outbound_support_enabled: true,
              cli_mcp_daemon_included: true,
              builtin_seo_authority_included: true,
              per_product_agent_isolation: false,
              team_alerts_included: false,
              permanent_free_cloud_tier: true,
            }
          : {
              plan_tier: 'cloud_free',
              plan_name: 'Cloud Free',
              plan_price_monthly_cents: 0,
              plan_price_annual_monthly_cents: 0,
              product_limit: ARCOPS_CLOUD_FREE_PRODUCT_LIMIT,
              member_limit: ARCOPS_CLOUD_FREE_MEMBER_LIMIT,
              events_limit_monthly: ARCOPS_CLOUD_FREE_EVENTS_LIMIT,
              bundled_tool_credits_cents: 0,
              trial_days: ARCOPS_V2_TRIAL_DAYS,
              unlimited_team_members: false,
              outbound_support_enabled: false,
              cli_mcp_daemon_included: false,
              builtin_seo_authority_included: true,
              per_product_agent_isolation: false,
              team_alerts_included: false,
              permanent_free_cloud_tier: true,
            };

  const override = parseProductLimitOverrides(env.ARCOPS_PRODUCT_LIMIT_OVERRIDES).get(orgId);
  if (override !== undefined) {
    return { ...base, product_limit: override };
  }
  return base;
}

export function validateToolCreditTopupDollars(
  amountDollars: unknown,
  opts?: { billingV2?: boolean },
): number {
  if (typeof amountDollars !== 'number' || !Number.isInteger(amountDollars)) {
    throw new PlatformBillingContractError('invalid_topup_pack_amount');
  }
  const allowlist: readonly number[] = opts?.billingV2
    ? ARCOPS_V2_TOOL_CREDIT_PACK_DOLLARS
    : ARCOPS_LEGACY_TOPUP_DOLLARS;
  if (!allowlist.includes(amountDollars)) {
    throw new PlatformBillingContractError('invalid_topup_pack_amount');
  }
  return amountDollars;
}

export function validateToolCreditTopupCents(
  amountCents: unknown,
  opts?: { billingV2?: boolean },
): number {
  if (typeof amountCents !== 'number' || !Number.isInteger(amountCents) || amountCents <= 0) {
    throw new PlatformBillingContractError('invalid_topup_pack_amount');
  }
  if (opts?.billingV2) {
    const allowedCents: readonly number[] = ARCOPS_V2_TOOL_CREDIT_PACK_CENTS;
    if (!allowedCents.includes(amountCents)) {
      throw new PlatformBillingContractError('invalid_topup_pack_amount');
    }
    return amountCents;
  }
  const legacyCents: readonly number[] = ARCOPS_LEGACY_TOPUP_DOLLARS.map((d) => d * 100);
  if (!legacyCents.includes(amountCents)) {
    throw new PlatformBillingContractError('invalid_topup_pack_amount');
  }
  return amountCents;
}

const TOPUP_IDEMPOTENCY_KEY_RE = /^[a-zA-Z0-9._:-]{8,128}$/;

export function normalizeTopupIdempotencyKey(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new PlatformBillingContractError('invalid_idempotency_key');
  }
  const trimmed = raw.trim();
  if (!TOPUP_IDEMPOTENCY_KEY_RE.test(trimmed)) {
    throw new PlatformBillingContractError('invalid_idempotency_key');
  }
  return trimmed;
}

export function buildToolCreditTopupIdempotencyKey(input: {
  orgId: string;
  siteId: number;
  amountCents: number;
  clientKey?: string | null;
}): string {
  const token = input.clientKey
    ? normalizeTopupIdempotencyKey(input.clientKey)
    : globalThis.crypto.randomUUID();
  return `arcops-topup:v2:${input.orgId}:${input.siteId}:${input.amountCents}:${token}`;
}

export interface SelfHostedToolMode {
  selfHosted: boolean;
  unlimitedServerBypass: boolean;
  toolProxyConfigured: boolean;
  toolUrl: string;
  hasToolKey: boolean;
}

export function resolveSelfHostedToolMode(
  env: NodeJS.ProcessEnv = process.env,
): SelfHostedToolMode {
  const selfHostedRaw = env.ARCOPS_SELF_HOSTED?.trim().toLowerCase();
  const selfHosted = selfHostedRaw === '1' || selfHostedRaw === 'true';
  const hasToolKey = Boolean(env.ARCOPS_TOOL_KEY?.trim());
  const toolUrl = (env.ARCOPS_TOOL_URL?.trim() || 'https://arcops.cc').replace(/\/+$/, '');
  return {
    selfHosted,
    unlimitedServerBypass: selfHosted,
    toolProxyConfigured: selfHosted && hasToolKey,
    toolUrl,
    hasToolKey,
  };
}
