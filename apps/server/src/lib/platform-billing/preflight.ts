import {
  ARCOPS_GROWTH_CURRENCY,
  ARCOPS_GROWTH_MONTHLY_AMOUNT_CENTS,
  ARCOPS_GROWTH_V2_ANNUAL_AMOUNT_CENTS,
  ARCOPS_GROWTH_V2_MONTHLY_AMOUNT_CENTS,
  ARCOPS_STARTER_V2_ANNUAL_AMOUNT_CENTS,
  ARCOPS_STARTER_V2_MONTHLY_AMOUNT_CENTS,
  ARCOPS_STUDIO_V2_ANNUAL_AMOUNT_CENTS,
  ARCOPS_STUDIO_V2_MONTHLY_AMOUNT_CENTS,
  PLATFORM_BILLING_EVENT_TYPES,
  type PlatformBillingInterval,
  type PlatformBillingV2PlanTier,
} from './contracts';

export const ARCOPS_V2_PRICE_SPECS = [
  {
    key: 'starter_v2_monthly',
    envVar: 'ARCOPS_STRIPE_PRICE_STARTER_V2_MONTHLY',
    tier: 'starter_v2' as PlatformBillingV2PlanTier,
    interval: 'month' as PlatformBillingInterval,
    unitAmount: ARCOPS_STARTER_V2_MONTHLY_AMOUNT_CENTS,
  },
  {
    key: 'starter_v2_annual',
    envVar: 'ARCOPS_STRIPE_PRICE_STARTER_V2_ANNUAL',
    tier: 'starter_v2' as PlatformBillingV2PlanTier,
    interval: 'year' as PlatformBillingInterval,
    unitAmount: ARCOPS_STARTER_V2_ANNUAL_AMOUNT_CENTS,
  },
  {
    key: 'growth_v2_monthly',
    envVar: 'ARCOPS_STRIPE_PRICE_GROWTH_V2_MONTHLY',
    tier: 'growth_v2' as PlatformBillingV2PlanTier,
    interval: 'month' as PlatformBillingInterval,
    unitAmount: ARCOPS_GROWTH_V2_MONTHLY_AMOUNT_CENTS,
  },
  {
    key: 'growth_v2_annual',
    envVar: 'ARCOPS_STRIPE_PRICE_GROWTH_V2_ANNUAL',
    tier: 'growth_v2' as PlatformBillingV2PlanTier,
    interval: 'year' as PlatformBillingInterval,
    unitAmount: ARCOPS_GROWTH_V2_ANNUAL_AMOUNT_CENTS,
  },
  {
    key: 'studio_v2_monthly',
    envVar: 'ARCOPS_STRIPE_PRICE_STUDIO_V2_MONTHLY',
    tier: 'studio_v2' as PlatformBillingV2PlanTier,
    interval: 'month' as PlatformBillingInterval,
    unitAmount: ARCOPS_STUDIO_V2_MONTHLY_AMOUNT_CENTS,
  },
  {
    key: 'studio_v2_annual',
    envVar: 'ARCOPS_STRIPE_PRICE_STUDIO_V2_ANNUAL',
    tier: 'studio_v2' as PlatformBillingV2PlanTier,
    interval: 'year' as PlatformBillingInterval,
    unitAmount: ARCOPS_STUDIO_V2_ANNUAL_AMOUNT_CENTS,
  },
] as const;

export type ArcopsV2PriceSpecKey = (typeof ARCOPS_V2_PRICE_SPECS)[number]['key'];

export type PlatformBillingPreflightCheckName =
  | 'initial_rollout_state'
  | 'canonical_app_url'
  | 'live_mode'
  | 'automatic_tax_decision'
  | 'checkout_terms_url'
  | 'growth_product'
  | 'growth_price'
  | 'v2_products'
  | 'v2_prices'
  | 'v2_legacy_studio_grandfather'
  | 'customer_portal'
  | 'webhook_endpoint'
  | 'webhook_secret';

export interface PlatformBillingPreflightCheck {
  name: PlatformBillingPreflightCheckName;
  ok: boolean;
  code: string;
}

export interface PlatformBillingPreflightPriceSnapshot {
  id: string;
  active: boolean;
  type: string;
  unitAmount: number | null;
  currency: string;
  interval: string | null;
  intervalCount: number | null;
  livemode: boolean;
  product: {
    active: boolean;
    livemode: boolean;
    deleted: boolean;
  } | null;
}

export interface PlatformBillingPreflightInput {
  billingV2Enabled?: boolean;
  appUrl: string | null;
  expectedPriceId?: string | null;
  expectedLivemode: boolean;
  automaticTaxEnabled: boolean;
  automaticTaxEnvExplicit: boolean;
  confirmedAutomaticTax: 'enabled' | 'disabled' | null;
  confirmedTermsUrl: string | null;
  rollout: {
    checkoutClosed: boolean;
    enforcementClosed: boolean;
    reconcileClosed: boolean;
    inviteOnly: boolean;
  };
  webhookSecretConfigured: boolean;
  price?: PlatformBillingPreflightPriceSnapshot | null;
  v2Prices?: Partial<
    Record<
      ArcopsV2PriceSpecKey,
      {
        expectedPriceId: string | null;
        price: PlatformBillingPreflightPriceSnapshot | null;
      }
    >
  >;
  legacyStudioPrice?: {
    expectedPriceId: string | null;
    price: PlatformBillingPreflightPriceSnapshot | null;
  } | null;
  portalConfigurations: Array<{
    active: boolean;
    isDefault: boolean;
    livemode: boolean;
    paymentMethodUpdate: boolean;
    invoiceHistory: boolean;
    subscriptionCancel: boolean;
    subscriptionCancelMode: string;
  }>;
  webhookEndpoints: Array<{
    url: string;
    status: string;
    livemode: boolean;
    enabledEvents: string[];
  }>;
  taxSettings: {
    livemode: boolean;
    status: string;
  } | null;
}

export interface PlatformBillingPreflightReport {
  ok: boolean;
  checks: PlatformBillingPreflightCheck[];
}

export const ARCOPS_PRODUCTION_APP_URL = 'https://arcops.cc';

function canonicalUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
      return null;
    return url.toString().replace(/\/$/, '');
  } catch {
    return null;
  }
}

function check(
  name: PlatformBillingPreflightCheckName,
  ok: boolean,
  passCode: string,
  failCode: string,
): PlatformBillingPreflightCheck {
  return { name, ok, code: ok ? passCode : failCode };
}

export function evaluatePlatformBillingPreflight(
  input: PlatformBillingPreflightInput,
): PlatformBillingPreflightReport {
  const appUrl = canonicalUrl(input.appUrl);
  const canonicalAppUrl = appUrl === ARCOPS_PRODUCTION_APP_URL;
  const expectedTermsUrl = `${ARCOPS_PRODUCTION_APP_URL}/terms`;
  const confirmedTermsUrl = canonicalUrl(input.confirmedTermsUrl);
  const expectedWebhookUrl = `${ARCOPS_PRODUCTION_APP_URL}/api/billing/webhook`;

  const initialRolloutState =
    input.rollout.checkoutClosed &&
    input.rollout.enforcementClosed &&
    input.rollout.reconcileClosed &&
    input.rollout.inviteOnly;
  const automaticTaxDecision =
    input.automaticTaxEnvExplicit &&
    input.confirmedAutomaticTax === (input.automaticTaxEnabled ? 'enabled' : 'disabled') &&
    (!input.automaticTaxEnabled ||
      (input.taxSettings?.livemode === true && input.taxSettings.status === 'active'));
  const termsUrl = confirmedTermsUrl === expectedTermsUrl;
  const portal = input.portalConfigurations.some(
    (configuration) =>
      configuration.active &&
      configuration.isDefault &&
      configuration.livemode === input.expectedLivemode &&
      configuration.paymentMethodUpdate &&
      configuration.invoiceHistory &&
      configuration.subscriptionCancel &&
      configuration.subscriptionCancelMode === 'at_period_end',
  );
  const requiredEvents = [...PLATFORM_BILLING_EVENT_TYPES];
  const webhook = input.webhookEndpoints.some((endpoint) => {
    const events = new Set(endpoint.enabledEvents);
    return (
      canonicalUrl(endpoint.url) === expectedWebhookUrl &&
      endpoint.status === 'enabled' &&
      endpoint.livemode === input.expectedLivemode &&
      events.size === requiredEvents.length &&
      requiredEvents.every((eventType) => events.has(eventType))
    );
  });

  if (input.billingV2Enabled) {
    const v2Entries = ARCOPS_V2_PRICE_SPECS.map((spec) => ({
      spec,
      entry: input.v2Prices?.[spec.key] ?? null,
    }));
    const distinctIds = new Set(
      v2Entries
        .map(({ entry }) => entry?.expectedPriceId)
        .filter((id): id is string => Boolean(id)),
    );
    const v2Products = v2Entries.every(
      ({ entry }) =>
        entry?.price?.product?.deleted === false &&
        entry.price.product.active &&
        entry.price.product.livemode === input.expectedLivemode,
    );
    const v2Prices =
      distinctIds.size === ARCOPS_V2_PRICE_SPECS.length &&
      v2Entries.every(({ spec, entry }) =>
        Boolean(
          entry?.expectedPriceId &&
          entry.price &&
          entry.price.id === entry.expectedPriceId &&
          entry.price.active &&
          entry.price.type === 'recurring' &&
          entry.price.unitAmount === spec.unitAmount &&
          entry.price.currency === ARCOPS_GROWTH_CURRENCY &&
          entry.price.interval === spec.interval &&
          entry.price.intervalCount === 1 &&
          entry.price.livemode === input.expectedLivemode,
        ),
      );
    const legacyEntry = input.legacyStudioPrice ?? null;
    const legacyStudioGrandfather = Boolean(
      legacyEntry?.expectedPriceId &&
      legacyEntry.price &&
      legacyEntry.price.id === legacyEntry.expectedPriceId &&
      legacyEntry.price.type === 'recurring' &&
      legacyEntry.price.unitAmount === ARCOPS_STUDIO_V2_MONTHLY_AMOUNT_CENTS &&
      legacyEntry.price.currency === ARCOPS_GROWTH_CURRENCY &&
      legacyEntry.price.interval === 'month' &&
      legacyEntry.price.intervalCount === 1 &&
      legacyEntry.price.livemode === input.expectedLivemode,
    );
    const liveMode =
      input.expectedLivemode &&
      v2Entries.every(
        ({ entry }) => entry?.price?.livemode === true && entry.price.product?.livemode === true,
      ) &&
      (!legacyEntry?.price || legacyEntry.price.livemode === true);

    const checks: PlatformBillingPreflightCheck[] = [
      check('initial_rollout_state', initialRolloutState, 'rollout_closed', 'rollout_not_closed'),
      check('canonical_app_url', canonicalAppUrl, 'app_url_verified', 'app_url_mismatch'),
      check('live_mode', liveMode, 'live_mode_verified', 'live_mode_mismatch'),
      check(
        'automatic_tax_decision',
        automaticTaxDecision,
        'automatic_tax_explicit',
        'automatic_tax_unconfirmed_or_unready',
      ),
      check('checkout_terms_url', termsUrl, 'terms_url_confirmed', 'terms_url_not_confirmed'),
      check('v2_products', v2Products, 'v2_products_active', 'v2_products_inactive_or_missing'),
      check('v2_prices', v2Prices, 'v2_prices_contract_verified', 'v2_prices_contract_mismatch'),
      check(
        'v2_legacy_studio_grandfather',
        legacyStudioGrandfather,
        'legacy_studio_price_verified',
        legacyEntry?.expectedPriceId
          ? 'legacy_studio_price_contract_mismatch'
          : 'legacy_studio_price_unconfigured',
      ),
      check('customer_portal', portal, 'portal_contract_verified', 'portal_contract_mismatch'),
      check('webhook_endpoint', webhook, 'webhook_contract_verified', 'webhook_contract_mismatch'),
      check(
        'webhook_secret',
        input.webhookSecretConfigured,
        'webhook_secret_configured',
        'webhook_secret_missing',
      ),
    ];
    return { ok: checks.every((item) => item.ok), checks };
  }

  const liveMode =
    input.expectedLivemode &&
    input.price?.livemode === true &&
    input.price?.product?.livemode === true;
  const product = input.price?.product?.deleted === false && input.price.product.active;
  const price = Boolean(
    input.expectedPriceId &&
    input.price &&
    input.price.id === input.expectedPriceId &&
    input.price.active &&
    input.price.type === 'recurring' &&
    input.price.unitAmount === ARCOPS_GROWTH_MONTHLY_AMOUNT_CENTS &&
    input.price.currency === ARCOPS_GROWTH_CURRENCY &&
    input.price.interval === 'month' &&
    input.price.intervalCount === 1,
  );

  const checks = [
    check('initial_rollout_state', initialRolloutState, 'rollout_closed', 'rollout_not_closed'),
    check('canonical_app_url', canonicalAppUrl, 'app_url_verified', 'app_url_mismatch'),
    check('live_mode', liveMode, 'live_mode_verified', 'live_mode_mismatch'),
    check(
      'automatic_tax_decision',
      automaticTaxDecision,
      'automatic_tax_explicit',
      'automatic_tax_unconfirmed_or_unready',
    ),
    check('checkout_terms_url', termsUrl, 'terms_url_confirmed', 'terms_url_not_confirmed'),
    check('growth_product', product, 'product_active', 'product_inactive_or_missing'),
    check('growth_price', price, 'price_contract_verified', 'price_contract_mismatch'),
    check('customer_portal', portal, 'portal_contract_verified', 'portal_contract_mismatch'),
    check('webhook_endpoint', webhook, 'webhook_contract_verified', 'webhook_contract_mismatch'),
    check(
      'webhook_secret',
      input.webhookSecretConfigured,
      'webhook_secret_configured',
      'webhook_secret_missing',
    ),
  ];

  return { ok: checks.every((item) => item.ok), checks };
}
