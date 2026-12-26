// Read-only production Stripe control-plane preflight.
//
// The command deliberately requires Kai's Terms and tax assertions as
// arguments. Stripe API readback verifies every machine-checkable fact and the
// output contains only stable check codes: no keys, account ids, object ids,
// endpoint ids, provider errors, or customer data.

import { parseArgs } from 'node:util';
import Stripe from 'stripe';

import {
  missingPlatformBillingConfig,
  readPlatformBillingConfig,
  resolveLegacyStudioV2MonthlyPriceIds,
} from '@/lib/platform-billing/contracts';
import {
  evaluatePlatformBillingPreflight,
  type ArcopsV2PriceSpecKey,
  type PlatformBillingPreflightInput,
  type PlatformBillingPreflightPriceSnapshot,
} from '@/lib/platform-billing/preflight';

function toPriceSnapshot(price: Stripe.Price): PlatformBillingPreflightPriceSnapshot {
  const expandedProduct = typeof price.product === 'object' ? price.product : null;
  const product = expandedProduct
    ? {
        active: !expandedProduct.deleted && expandedProduct.active,
        livemode: !expandedProduct.deleted && expandedProduct.livemode,
        deleted: expandedProduct.deleted === true,
      }
    : null;
  return {
    id: price.id,
    active: price.active,
    type: price.type,
    unitAmount: price.unit_amount,
    currency: price.currency,
    interval: price.recurring?.interval ?? null,
    intervalCount: price.recurring?.interval_count ?? null,
    livemode: price.livemode,
    product,
  };
}

const { values: args } = parseArgs({
  options: {
    'confirm-terms-url': { type: 'string' },
    'confirm-automatic-tax': { type: 'string' },
  },
});

const config = readPlatformBillingConfig();
const missing = [
  ...new Set([
    ...missingPlatformBillingConfig(config, 'checkout'),
    ...missingPlatformBillingConfig(config, 'portal'),
    ...missingPlatformBillingConfig(config, 'webhook'),
  ]),
].sort();

if (missing.length > 0) {
  console.error(
    JSON.stringify({
      ok: false,
      error: 'platform_billing_preflight_unconfigured',
      missing,
    }),
  );
  process.exit(2);
}

const confirmedAutomaticTax =
  args['confirm-automatic-tax'] === 'enabled' || args['confirm-automatic-tax'] === 'disabled'
    ? args['confirm-automatic-tax']
    : null;
const confirmedTermsUrl =
  typeof args['confirm-terms-url'] === 'string' ? args['confirm-terms-url'].trim() : null;
const expectedWebhookUrl = `${config.appUrl}/api/billing/webhook`;

const stripe = new Stripe(config.secretKey!, { maxNetworkRetries: 2, timeout: 10_000 });

try {
  const [portalPage, taxSettings] = await Promise.all([
    stripe.billingPortal.configurations.list({ active: true, is_default: true, limit: 100 }),
    config.automaticTaxEnabled ? stripe.tax.settings.retrieve() : Promise.resolve(null),
  ]);

  const webhookEndpoints: PlatformBillingPreflightInput['webhookEndpoints'] = [];
  let scannedEndpoints = 0;
  for await (const endpoint of stripe.webhookEndpoints.list({ limit: 100 })) {
    scannedEndpoints += 1;
    if (endpoint.url === expectedWebhookUrl) {
      webhookEndpoints.push({
        url: endpoint.url,
        status: endpoint.status,
        livemode: endpoint.livemode,
        enabledEvents: endpoint.enabled_events,
      });
    }
    if (scannedEndpoints >= 1_000) break;
  }

  const baseInput = {
    appUrl: config.appUrl,
    expectedLivemode: config.expectedLivemode,
    automaticTaxEnabled: config.automaticTaxEnabled,
    automaticTaxEnvExplicit:
      process.env.ARCOPS_STRIPE_AUTOMATIC_TAX_ENABLED === '0' ||
      process.env.ARCOPS_STRIPE_AUTOMATIC_TAX_ENABLED === '1',
    confirmedAutomaticTax,
    confirmedTermsUrl,
    rollout: {
      checkoutClosed: process.env.ARCOPS_CHECKOUT_ENABLED === '0',
      enforcementClosed: process.env.ARCOPS_BILLING_ENFORCEMENT_ENABLED === '0',
      reconcileClosed: process.env.ARCOPS_PLATFORM_BILLING_RECONCILE_ENABLED === '0',
      inviteOnly: process.env.INVITE_ONLY === '1',
    },
    webhookSecretConfigured: config.webhookSecret?.startsWith('whsec_') === true,
    portalConfigurations: portalPage.data.map((configuration) => ({
      active: configuration.active,
      isDefault: configuration.is_default,
      livemode: configuration.livemode,
      paymentMethodUpdate: configuration.features.payment_method_update.enabled,
      invoiceHistory: configuration.features.invoice_history.enabled,
      subscriptionCancel: configuration.features.subscription_cancel.enabled,
      subscriptionCancelMode: configuration.features.subscription_cancel.mode,
    })),
    webhookEndpoints,
    taxSettings: taxSettings
      ? { livemode: taxSettings.livemode, status: taxSettings.status }
      : null,
  };

  let report;
  if (config.billingV2Enabled) {
    const v2Entries: Array<{ key: ArcopsV2PriceSpecKey; id: string }> = [
      { key: 'starter_v2_monthly', id: config.starterV2MonthlyPriceId! },
      { key: 'starter_v2_annual', id: config.starterV2AnnualPriceId! },
      { key: 'growth_v2_monthly', id: config.growthV2MonthlyPriceId! },
      { key: 'growth_v2_annual', id: config.growthV2AnnualPriceId! },
      { key: 'studio_v2_monthly', id: config.studioV2MonthlyPriceId! },
      { key: 'studio_v2_annual', id: config.studioV2AnnualPriceId! },
    ];
    const legacyStudioId = resolveLegacyStudioV2MonthlyPriceIds(config)[0] ?? null;
    const [retrievedV2, retrievedLegacy] = await Promise.all([
      Promise.all(
        v2Entries.map(async ({ key, id }) => ({
          key,
          id,
          price: toPriceSnapshot(await stripe.prices.retrieve(id, { expand: ['product'] })),
        })),
      ),
      legacyStudioId
        ? stripe.prices
            .retrieve(legacyStudioId, { expand: ['product'] })
            .then(toPriceSnapshot)
            .catch(() => null)
        : Promise.resolve(null),
    ]);

    const v2Prices: NonNullable<PlatformBillingPreflightInput['v2Prices']> = {};
    for (const item of retrievedV2) {
      v2Prices[item.key] = { expectedPriceId: item.id, price: item.price };
    }

    report = evaluatePlatformBillingPreflight({
      ...baseInput,
      billingV2Enabled: true,
      v2Prices,
      legacyStudioPrice: legacyStudioId
        ? { expectedPriceId: legacyStudioId, price: retrievedLegacy }
        : null,
    });
  } else {
    const price = await stripe.prices.retrieve(config.growthMonthlyPriceId!, {
      expand: ['product'],
    });
    report = evaluatePlatformBillingPreflight({
      ...baseInput,
      billingV2Enabled: false,
      expectedPriceId: config.growthMonthlyPriceId,
      price: toPriceSnapshot(price),
    });
  }

  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exit(1);
} catch {
  console.error(JSON.stringify({ ok: false, error: 'stripe_live_readback_failed' }));
  process.exit(1);
}
