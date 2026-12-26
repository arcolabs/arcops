import { describe, expect, it } from 'bun:test';

import type { PlatformBillingPreflightInput } from './preflight';
import { evaluatePlatformBillingPreflight } from './preflight';

function validInput(): PlatformBillingPreflightInput {
  return {
    appUrl: 'https://arcops.cc',
    expectedPriceId: 'price_growth_monthly',
    expectedLivemode: true,
    automaticTaxEnabled: true,
    automaticTaxEnvExplicit: true,
    confirmedAutomaticTax: 'enabled',
    confirmedTermsUrl: 'https://arcops.cc/terms',
    rollout: {
      checkoutClosed: true,
      enforcementClosed: true,
      reconcileClosed: true,
      inviteOnly: true,
    },
    webhookSecretConfigured: true,
    price: {
      id: 'price_growth_monthly',
      active: true,
      type: 'recurring',
      unitAmount: 9_900,
      currency: 'usd',
      interval: 'month',
      intervalCount: 1,
      livemode: true,
      product: { active: true, livemode: true, deleted: false },
    },
    portalConfigurations: [
      {
        active: true,
        isDefault: true,
        livemode: true,
        paymentMethodUpdate: true,
        invoiceHistory: true,
        subscriptionCancel: true,
        subscriptionCancelMode: 'at_period_end',
      },
    ],
    webhookEndpoints: [
      {
        url: 'https://arcops.cc/api/billing/webhook',
        status: 'enabled',
        livemode: true,
        enabledEvents: [
          'checkout.session.completed',
          'customer.subscription.created',
          'customer.subscription.updated',
          'customer.subscription.deleted',
          'invoice.paid',
          'invoice.payment_failed',
        ],
      },
    ],
    taxSettings: { livemode: true, status: 'active' },
  };
}

describe('platform billing live preflight', () => {
  it('accepts the frozen paid-v1 control-plane contract', () => {
    const report = evaluatePlatformBillingPreflight(validInput());

    expect(report.ok).toBe(true);
    expect(report.checks.every((item) => item.ok)).toBe(true);
  });

  it('fails closed on price, Portal, or webhook drift', () => {
    const input = validInput();
    input.price!.unitAmount = 10_000;
    input.portalConfigurations[0]!.subscriptionCancelMode = 'immediately';
    input.webhookEndpoints[0]!.enabledEvents = ['invoice.paid'];

    const report = evaluatePlatformBillingPreflight(input);
    const failed = report.checks.filter((item) => !item.ok).map((item) => item.name);

    expect(report.ok).toBe(false);
    expect(failed).toEqual(['growth_price', 'customer_portal', 'webhook_endpoint']);
  });

  it('rejects a non-canonical production app URL', () => {
    const input = validInput();
    input.appUrl = 'https://legacy.example.com';

    const report = evaluatePlatformBillingPreflight(input);

    expect(report.ok).toBe(false);
    expect(report.checks.find((item) => item.name === 'canonical_app_url')).toEqual({
      name: 'canonical_app_url',
      ok: false,
      code: 'app_url_mismatch',
    });
  });

  it('rejects wildcard or additional webhook event subscriptions', () => {
    const wildcard = validInput();
    wildcard.webhookEndpoints[0]!.enabledEvents = ['*'];
    const extra = validInput();
    extra.webhookEndpoints[0]!.enabledEvents.push('customer.created');

    expect(
      evaluatePlatformBillingPreflight(wildcard).checks.find(
        (item) => item.name === 'webhook_endpoint',
      )?.ok,
    ).toBe(false);
    expect(
      evaluatePlatformBillingPreflight(extra).checks.find(
        (item) => item.name === 'webhook_endpoint',
      )?.ok,
    ).toBe(false);
  });

  it('requires explicit human Terms and tax assertions with rollout switches closed', () => {
    const input = validInput();
    input.confirmedTermsUrl = null;
    input.confirmedAutomaticTax = 'disabled';
    input.rollout.checkoutClosed = false;

    const report = evaluatePlatformBillingPreflight(input);
    const failed = report.checks.filter((item) => !item.ok).map((item) => item.name);

    expect(report.ok).toBe(false);
    expect(failed).toEqual([
      'initial_rollout_state',
      'automatic_tax_decision',
      'checkout_terms_url',
    ]);
  });

  it('requires active live Stripe Tax settings when Automatic Tax is enabled', () => {
    const input = validInput();
    input.taxSettings = { livemode: true, status: 'pending' };

    const report = evaluatePlatformBillingPreflight(input);

    expect(report.ok).toBe(false);
    expect(report.checks.find((item) => item.name === 'automatic_tax_decision')).toEqual({
      name: 'automatic_tax_decision',
      ok: false,
      code: 'automatic_tax_unconfirmed_or_unready',
    });
  });

  it('validates all 6 V2 monthly + annual live prices and legacy $99 grandfathering when billingV2Enabled=true', () => {
    const base = validInput();
    const makeV2Price = (
      id: string,
      unitAmount: number,
      interval: 'month' | 'year',
      active = true,
    ) => ({
      expectedPriceId: id,
      price: {
        id,
        active,
        type: 'recurring',
        unitAmount,
        currency: 'usd',
        interval,
        intervalCount: 1,
        livemode: true,
        product: { active: true, livemode: true, deleted: false },
      },
    });

    const v2Input: PlatformBillingPreflightInput = {
      ...base,
      billingV2Enabled: true,
      price: null,
      v2Prices: {
        starter_v2_monthly: makeV2Price('price_starter_m', 1_900, 'month'),
        starter_v2_annual: makeV2Price('price_starter_y', 18_000, 'year'),
        growth_v2_monthly: makeV2Price('price_growth_m', 4_900, 'month'),
        growth_v2_annual: makeV2Price('price_growth_y', 46_800, 'year'),
        studio_v2_monthly: makeV2Price('price_studio_m', 9_900, 'month'),
        studio_v2_annual: makeV2Price('price_studio_y', 94_800, 'year'),
      },
      legacyStudioPrice: makeV2Price('price_1U7bzKE9SxlX0Zblhb1vYGwB', 9_900, 'month', false),
    };

    const okReport = evaluatePlatformBillingPreflight(v2Input);
    expect(okReport.ok).toBe(true);
    expect(okReport.checks.every((item) => item.ok)).toBe(true);

    // Price drift on annual Studio price fails closed
    const badAnnual: PlatformBillingPreflightInput = {
      ...v2Input,
      v2Prices: {
        ...v2Input.v2Prices,
        studio_v2_annual: makeV2Price('price_studio_y', 90_000, 'year'),
      },
    };
    expect(
      evaluatePlatformBillingPreflight(badAnnual).checks.find((item) => item.name === 'v2_prices'),
    ).toEqual({
      name: 'v2_prices',
      ok: false,
      code: 'v2_prices_contract_mismatch',
    });

    // Missing legacy $99 grandfather price fails closed so existing customer cannot silently downgrade
    const missingLegacy: PlatformBillingPreflightInput = {
      ...v2Input,
      legacyStudioPrice: null,
    };
    expect(
      evaluatePlatformBillingPreflight(missingLegacy).checks.find(
        (item) => item.name === 'v2_legacy_studio_grandfather',
      ),
    ).toEqual({
      name: 'v2_legacy_studio_grandfather',
      ok: false,
      code: 'legacy_studio_price_unconfigured',
    });
  });
});
