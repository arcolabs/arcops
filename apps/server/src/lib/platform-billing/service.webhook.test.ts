import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type Stripe from 'stripe';

import type { PlatformBillingConfig } from './contracts';

process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:5432/test';
mock.module('@/db/client', () => ({ db: {} }));
const { TenantDB: RealTenantDB } = await import('@/lib/db/tenant');

type Reservation = {
  status: 'processing' | 'processed' | 'ignored' | 'rejected';
  duplicate: boolean;
};

const reservations: unknown[] = [];
const finalizations: Array<{ stripeEventId: string; update: Record<string, unknown> }> = [];
let nextReservation: Reservation = { status: 'processing', duplicate: false };

class FakeTenantError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: string,
  ) {
    super(code);
  }
}

mock.module('@/lib/db/tenant', () => ({
  TenantDB: Object.assign(function MockTenantDB() {}, {
    prototype: RealTenantDB.prototype,
    forOrg: RealTenantDB.forOrg,
    reservePlatformBillingEvent: async (input: unknown) => {
      reservations.push(input);
      return nextReservation;
    },
    finalizePlatformBillingEvent: async (
      stripeEventId: string,
      update: Record<string, unknown>,
    ) => {
      finalizations.push({ stripeEventId, update });
    },
  }),
  TenantError: FakeTenantError,
}));
mock.module('@/lib/workspace-onboarding', () => ({
  applyWorkspaceCreditTopup: async () => {
    throw new Error('not used by this suite');
  },
  disableWorkspaceAutoTopupServerSide: async () => {},
  readWorkspaceUsageAndSettings: async () => {
    throw new Error('not used by this suite');
  },
}));

const { processPlatformBillingEvent } = await import('./service');

const config: PlatformBillingConfig = {
  checkoutEnabled: true,
  enforcementEnabled: true,
  automaticTaxEnabled: false,
  expectedLivemode: false,
  secretKey: 'sk_test_platform_billing',
  webhookSecret: 'whsec_platform_billing',
  growthMonthlyPriceId: 'price_growth_monthly',
  appUrl: 'https://arcops.test',
};

function event(id: string, type: string, object: Record<string, unknown>): Stripe.Event {
  return {
    id,
    object: 'event',
    api_version: '2026-06-30.basil',
    created: 1_800_000_000,
    data: { object },
    livemode: false,
    pending_webhooks: 1,
    request: null,
    type,
  } as unknown as Stripe.Event;
}

async function processEvent(stripeEvent: Stripe.Event) {
  return processPlatformBillingEvent({
    event: stripeEvent,
    payload: { id: stripeEvent.id },
    config,
    stripe: {
      subscriptions: {
        retrieve: async () => {
          throw new Error('A missing-subscription event must not reach Stripe readback.');
        },
      },
    } as unknown as Stripe,
  });
}

beforeEach(() => {
  reservations.length = 0;
  finalizations.length = 0;
  nextReservation = { status: 'processing', duplicate: false };
});

describe('platform billing non-subscription sibling events', () => {
  test('records and acknowledges a foreign one-off Checkout Session', async () => {
    const stripeEvent = event('evt_foreign_checkout', 'checkout.session.completed', {
      id: 'cs_foreign_one_off',
      object: 'checkout.session',
      mode: 'payment',
      payment_status: 'paid',
      subscription: null,
      metadata: { app: 'cronpulse', pack_id: 'credit_pack' },
    });

    await expect(processEvent(stripeEvent)).resolves.toEqual({
      status: 'ignored',
      duplicate: false,
      ignored: true,
      reason: 'non_subscription_event',
    });
    expect(reservations).toHaveLength(1);
    expect(finalizations).toEqual([
      {
        stripeEventId: stripeEvent.id,
        update: { status: 'ignored', errorCode: 'non_subscription_event' },
      },
    ]);
  });

  test('records and acknowledges a foreign paid invoice without a subscription', async () => {
    const stripeEvent = event('evt_foreign_invoice', 'invoice.paid', {
      id: 'in_foreign_one_off',
      object: 'invoice',
      subscription: null,
      parent: { subscription_details: { subscription: null } },
      metadata: { pack_id: 'credit_pack' },
    });

    await expect(processEvent(stripeEvent)).resolves.toMatchObject({
      status: 'ignored',
      duplicate: false,
      ignored: true,
      reason: 'non_subscription_event',
    });
    expect(finalizations).toEqual([
      {
        stripeEventId: stripeEvent.id,
        update: { status: 'ignored', errorCode: 'non_subscription_event' },
      },
    ]);
  });

  test('keeps terminal replay handling unchanged for an ignored sibling event', async () => {
    nextReservation = { status: 'ignored', duplicate: true };
    const stripeEvent = event('evt_foreign_replay', 'invoice.paid', {
      id: 'in_foreign_replay',
      object: 'invoice',
      metadata: { app: 'exampleapp' },
    });

    await expect(processEvent(stripeEvent)).resolves.toEqual({
      status: 'ignored',
      duplicate: true,
    });
    expect(finalizations).toHaveLength(0);
  });

  test('still rejects malformed Arcops events and subscription-mode foreign events', async () => {
    const malformedArcops = event('evt_arcops_missing_sub', 'checkout.session.completed', {
      id: 'cs_arcops_missing_sub',
      object: 'checkout.session',
      mode: 'subscription',
      subscription: null,
      metadata: {
        app: 'exampleapp',
        arcops_site_id: '7',
        arcops_org_id: 'org_1',
        arcops_plan_code: 'growth_monthly',
      },
    });
    const foreignSubscription = event(
      'evt_foreign_subscription_missing_id',
      'checkout.session.completed',
      {
        id: 'cs_foreign_subscription',
        object: 'checkout.session',
        mode: 'subscription',
        subscription: null,
        metadata: { app: 'exampleapp' },
      },
    );

    await expect(processEvent(malformedArcops)).rejects.toMatchObject({
      code: 'billing_subscription_id_missing',
      httpStatus: 400,
    });
    await expect(processEvent(foreignSubscription)).rejects.toMatchObject({
      code: 'billing_subscription_id_missing',
      httpStatus: 400,
    });
    expect(finalizations).toEqual([
      {
        stripeEventId: malformedArcops.id,
        update: { status: 'rejected', errorCode: 'billing_subscription_id_missing' },
      },
      {
        stripeEventId: foreignSubscription.id,
        update: { status: 'rejected', errorCode: 'billing_subscription_id_missing' },
      },
    ]);
  });
});
