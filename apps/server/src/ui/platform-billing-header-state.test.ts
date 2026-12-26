import { describe, expect, test } from 'bun:test';

import type { PlatformBillingPayload } from '@/ui/query-options';
import { platformBillingHeaderState } from './platform-billing-header-state';

function billing(overrides: Partial<PlatformBillingPayload> = {}): PlatformBillingPayload {
  return {
    plan: {
      code: 'growth_monthly',
      amount_cents: 9900,
      currency: 'usd',
      interval: 'month',
      trial_days: 30,
    },
    trial_available: true,
    checkout_enabled: false,
    enforcement_enabled: false,
    configured: false,
    access: {
      source: 'none',
      access_state: 'required',
      current_period_start: null,
      current_period_end: null,
    },
    entitlement: null,
    ...overrides,
  };
}

function state(overrides: Partial<Parameters<typeof platformBillingHeaderState>[0]> = {}) {
  return platformBillingHeaderState({
    billing: billing(),
    isPending: false,
    isError: false,
    canManage: true,
    ...overrides,
  });
}

describe('platform billing header state', () => {
  test('never presents a failed or missing billing read as free discovery', () => {
    expect(state({ billing: undefined, isError: true })).toEqual({
      eyebrow: 'Arcops plan',
      label: 'Plan unavailable',
      action: null,
      retry: true,
      alert: 'Arcops could not verify the current plan. No billing action was taken.',
    });
    expect(state({ billing: undefined })).toMatchObject({
      label: 'Plan unavailable',
      action: null,
      retry: true,
    });
    expect(state({ isPending: true, billing: undefined })).toEqual({
      eyebrow: 'Arcops plan',
      label: 'Checking plan',
      action: null,
      retry: false,
      alert: null,
    });
  });

  test('keeps closed rollout free and exposes Checkout only from verified server state', () => {
    expect(state()).toMatchObject({ label: 'Daily execution locked', action: null });
    expect(
      state({
        billing: billing({ checkout_enabled: true, configured: true }),
      }),
    ).toMatchObject({ label: 'Daily execution locked', action: 'checkout' });
    expect(
      state({
        billing: billing({ checkout_enabled: true, configured: true }),
        canManage: false,
      }),
    ).toMatchObject({ label: 'Daily execution locked', action: null });
    expect(
      state({
        billing: billing({ checkout_enabled: true, configured: true }),
        returnState: 'success',
      }),
    ).toMatchObject({ label: 'Confirming payment', action: null });
  });

  test('labels explicit access sources and routes every existing subscription to Portal', () => {
    expect(
      state({
        billing: billing({
          access: {
            ...billing().access,
            source: 'internal',
            access_state: 'active',
            current_period_start: '2026-08-23T00:00:00.000Z',
            current_period_end: '2026-09-23T00:00:00.000Z',
          },
        }),
      }),
    ).toMatchObject({
      eyebrow: 'Arcops Growth',
      label: 'Growth · Internal',
      action: null,
    });
    expect(
      state({
        billing: billing({
          access: { ...billing().access, source: 'complimentary', access_state: 'active' },
        }),
      }),
    ).toMatchObject({ label: 'Growth · Complimentary', action: null });

    const activeEntitlement = {
      status: 'active',
      access_state: 'active' as const,
      current_period_start: '2026-08-01T00:00:00.000Z',
      current_period_end: '2026-09-01T00:00:00.000Z',
      trial_started_at: null,
      trial_ends_at: null,
      cancel_at_period_end: false,
      grace_until: null,
    };
    expect(
      state({
        billing: billing({
          access: {
            ...billing().access,
            source: 'subscription',
            access_state: 'active',
            current_period_start: activeEntitlement.current_period_start,
            current_period_end: activeEntitlement.current_period_end,
          },
          entitlement: activeEntitlement,
        }),
      }),
    ).toMatchObject({
      eyebrow: 'Arcops Growth',
      label: 'Growth · Active',
      action: 'portal',
    });
    expect(
      state({
        billing: billing({
          access: {
            ...billing().access,
            source: 'subscription',
            access_state: 'active',
            current_period_start: activeEntitlement.current_period_start,
            current_period_end: activeEntitlement.current_period_end,
          },
          entitlement: { ...activeEntitlement, cancel_at_period_end: true },
        }),
      }),
    ).toMatchObject({ label: 'Growth · Ends this period', action: 'portal' });
    expect(
      state({
        billing: billing({
          trial_available: false,
          access: {
            ...billing().access,
            source: 'subscription',
            access_state: 'trial',
            current_period_start: '2026-08-22T00:00:00.000Z',
            current_period_end: '2026-08-29T00:00:00.000Z',
          },
          entitlement: {
            ...activeEntitlement,
            status: 'trialing',
            access_state: 'trial',
            current_period_start: '2026-08-22T00:00:00.000Z',
            current_period_end: '2026-08-29T00:00:00.000Z',
            trial_started_at: '2026-08-22T00:00:00.000Z',
            trial_ends_at: '2026-08-29T00:00:00.000Z',
          },
        }),
      }),
    ).toMatchObject({ label: 'Growth · Free trial', action: 'portal' });
    expect(
      state({
        billing: billing({
          trial_available: false,
          access: {
            ...billing().access,
            source: 'subscription',
            access_state: 'trial',
            current_period_start: '2026-08-22T00:00:00.000Z',
            current_period_end: '2026-08-29T00:00:00.000Z',
          },
          entitlement: {
            ...activeEntitlement,
            status: 'trialing',
            access_state: 'trial',
            current_period_start: '2026-08-22T00:00:00.000Z',
            current_period_end: '2026-08-29T00:00:00.000Z',
            trial_started_at: '2026-08-22T00:00:00.000Z',
            trial_ends_at: '2026-08-29T00:00:00.000Z',
            cancel_at_period_end: true,
          },
        }),
      }),
    ).toMatchObject({ label: 'Growth · Trial ending', action: 'portal' });
    expect(
      state({
        billing: billing({
          access: {
            ...billing().access,
            source: 'subscription',
            access_state: 'past_due',
            current_period_start: activeEntitlement.current_period_start,
            current_period_end: activeEntitlement.current_period_end,
          },
          entitlement: { ...activeEntitlement, status: 'past_due', access_state: 'past_due' },
        }),
      }),
    ).toMatchObject({ label: 'Growth · Payment due', action: 'portal' });
  });
});
