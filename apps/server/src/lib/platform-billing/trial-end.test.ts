// Unit tests for the V1 §7 trial early-end decision: the free trial covers
// the first three shipped deliverables (verified releases) inside the trial
// window. `@/db/client` throws at import without DATABASE_URL and the Stripe
// client is injected, so the decision is exercised without any infrastructure.
import { describe, expect, mock, test } from 'bun:test';
import type Stripe from 'stripe';

import type { PlatformBillingConfig } from './contracts';

mock.module('@/db/client', () => ({ db: {} }));

const { endTrialAfterFreeDeliverables } = await import('./service');

type TrialEndReadState = {
  orgId: string;
  stripeSubscriptionId: string | null;
  subscriptionStatus: string;
  trialStartedAt: Date | null;
  verifiedReceiptCreatedAts: Date[];
};

const SITE_ID = 7;
const NOW = new Date('2026-10-01T00:00:00.000Z');
const TRIAL_START = new Date('2026-09-15T00:00:00.000Z');

const CONFIG: PlatformBillingConfig = {
  checkoutEnabled: true,
  enforcementEnabled: false,
  automaticTaxEnabled: false,
  expectedLivemode: false,
  secretKey: 'sk_test_dummy',
  webhookSecret: null,
  growthMonthlyPriceId: 'price_growth',
  appUrl: 'https://arcops.test',
};

function state(overrides: Partial<TrialEndReadState> = {}): TrialEndReadState {
  return {
    orgId: 'org_1',
    stripeSubscriptionId: 'sub_1',
    subscriptionStatus: 'trialing',
    trialStartedAt: TRIAL_START,
    verifiedReceiptCreatedAts: [],
    ...overrides,
  };
}

function receiptDates(...offsetsDays: number[]): Date[] {
  return offsetsDays.map((days) => new Date(TRIAL_START.getTime() + days * 86_400_000));
}

function fakeStripe(fail = false) {
  const calls: Array<{ id: string; params: unknown; options: unknown }> = [];
  const stripe = {
    subscriptions: {
      update: async (id: string, params: unknown, options: unknown) => {
        calls.push({ id, params, options });
        if (fail) throw new Error('stripe unavailable');
        return {};
      },
    },
  } as unknown as Stripe;
  return { stripe, calls };
}

function run(input: { readState: TrialEndReadState | null; stripe: Stripe }): Promise<void> {
  return endTrialAfterFreeDeliverables({
    siteId: SITE_ID,
    now: NOW,
    stripe: input.stripe,
    config: CONFIG,
    readState: async () => input.readState,
  });
}

describe('endTrialAfterFreeDeliverables', () => {
  test('ends the trial once the third deliverable ships inside the window', async () => {
    const { stripe, calls } = fakeStripe();

    await run({ readState: state({ verifiedReceiptCreatedAts: receiptDates(1, 5, 9) }), stripe });

    expect(calls).toEqual([
      {
        id: 'sub_1',
        params: { trial_end: 'now' },
        options: { idempotencyKey: `arcops-trial-end:${SITE_ID}:sub_1` },
      },
    ]);
  });

  test('does nothing with only two verified deliverables', async () => {
    const { stripe, calls } = fakeStripe();

    await run({ readState: state({ verifiedReceiptCreatedAts: receiptDates(1, 5) }), stripe });

    expect(calls).toEqual([]);
  });

  test('does nothing when the subscription is not trialing', async () => {
    const { stripe, calls } = fakeStripe();

    await run({
      readState: state({
        subscriptionStatus: 'active',
        verifiedReceiptCreatedAts: receiptDates(1, 5, 9),
      }),
      stripe,
    });

    expect(calls).toEqual([]);
  });

  test('ignores releases created before the trial started', async () => {
    const { stripe, calls } = fakeStripe();

    await run({
      readState: state({ verifiedReceiptCreatedAts: receiptDates(-3, 1, 5) }),
      stripe,
    });

    expect(calls).toEqual([]);
  });

  test('swallows a Stripe failure instead of failing the release', async () => {
    const { stripe, calls } = fakeStripe(true);

    await expect(
      run({ readState: state({ verifiedReceiptCreatedAts: receiptDates(1, 5, 9) }), stripe }),
    ).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
  });
});
