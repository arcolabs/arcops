import { describe, expect, it } from 'bun:test';

import type { PaidV1AcceptanceInput } from './acceptance';
import { evaluatePaidV1Acceptance } from './acceptance';

const BUILD = 'a'.repeat(40);
const NOW = new Date('2026-08-22T12:00:00.000Z');

function darkInput(): PaidV1AcceptanceInput {
  return {
    phase: 'dark',
    expectedBuild: BUILD,
    health: { status: 200, body: 'ok', build: BUILD },
    operations: {
      status: 200,
      build: BUILD,
      body: {
        status: 'ok',
        components: [
          {
            name: 'platform-billing-reconcile',
            state: 'disabled',
            disabledCode: 'kill_switch',
            lastSuccessAt: null,
            consecutiveFailures: 0,
          },
        ],
      },
    },
    billing: {
      status: 200,
      body: {
        plan: {
          code: 'growth_monthly',
          amount_cents: 9_900,
          currency: 'usd',
          interval: 'month',
          trial_days: 30,
        },
        trial_available: true,
        checkout_enabled: false,
        enforcement_enabled: false,
        configured: true,
        access: {
          source: 'none',
          access_state: 'required',
          current_period_start: null,
          current_period_end: null,
        },
        entitlement: null,
      },
    },
    now: NOW,
  };
}

function activeEntitlement() {
  return {
    status: 'active',
    access_state: 'active',
    current_period_start: '2026-08-01T00:00:00.000Z',
    current_period_end: '2026-09-01T00:00:00.000Z',
    trial_started_at: null,
    trial_ends_at: null,
    cancel_at_period_end: false,
    grace_until: null,
  };
}

describe('paid v1 production acceptance', () => {
  it('accepts the credential-free foundation with every billing switch closed', () => {
    const input = darkInput();
    input.phase = 'foundation';
    (input.billing.body as any).configured = false;

    expect(evaluatePaidV1Acceptance(input).ok).toBe(true);
  });

  it('accepts an exact dark deployment with an unsubscribed Product', () => {
    const report = evaluatePaidV1Acceptance(darkInput());

    expect(report.ok).toBe(true);
    expect(report.checks.every((item) => item.ok)).toBe(true);
  });

  it('fails on build drift or an armed reconcile job during dark rollout', () => {
    const input = darkInput();
    input.operations.build = 'b'.repeat(40);
    const component = (input.operations.body as any).components[0];
    component.state = 'ok';
    component.disabledCode = null;

    const failed = evaluatePaidV1Acceptance(input)
      .checks.filter((item) => !item.ok)
      .map((item) => item.name);

    expect(failed).toEqual(['deployed_build', 'reconcile_state']);
  });

  it('rejects plan drift and any extra billing response field', () => {
    const input = darkInput();
    const body = input.billing.body as any;
    body.plan.amount_cents = 10_000;
    body.stripe_customer_id = 'cus_must_never_be_exposed';

    const failed = evaluatePaidV1Acceptance(input)
      .checks.filter((item) => !item.ok)
      .map((item) => item.name);

    expect(failed).toEqual(['billing_response_contract', 'plan_contract']);
  });

  it('rejects an extra field in the access readback', () => {
    const input = darkInput();
    const access = (input.billing.body as any).access;
    access.release_allowance = 30;

    expect(
      evaluatePaidV1Acceptance(input).checks.find(
        (item) => item.name === 'billing_response_contract',
      ),
    ).toMatchObject({ ok: false, code: 'billing_response_contract_mismatch' });
  });

  it('accepts Checkout after authoritative entitlement and reconcile readback', () => {
    const input = darkInput();
    input.phase = 'checkout';
    const billing = input.billing.body as any;
    billing.checkout_enabled = true;
    billing.trial_available = false;
    billing.entitlement = activeEntitlement();
    billing.access = {
      source: 'subscription',
      access_state: 'active',
      current_period_start: billing.entitlement.current_period_start,
      current_period_end: billing.entitlement.current_period_end,
    };
    const component = (input.operations.body as any).components[0];
    component.state = 'ok';
    component.disabledCode = null;
    component.lastSuccessAt = '2026-08-22T11:00:00.000Z';

    expect(evaluatePaidV1Acceptance(input).ok).toBe(true);
  });

  it('requires enforcement and a current subscription entitlement in the final phase', () => {
    const input = darkInput();
    input.phase = 'enforced';
    const billing = input.billing.body as any;
    billing.checkout_enabled = true;
    billing.trial_available = false;
    billing.entitlement = activeEntitlement();
    billing.access = {
      source: 'subscription',
      access_state: 'active',
      current_period_start: billing.entitlement.current_period_start,
      current_period_end: billing.entitlement.current_period_end,
    };
    const component = (input.operations.body as any).components[0];
    component.state = 'ok';
    component.disabledCode = null;
    component.lastSuccessAt = '2026-08-22T11:00:00.000Z';

    const report = evaluatePaidV1Acceptance(input);

    expect(report.ok).toBe(false);
    expect(report.checks.find((item) => item.name === 'rollout_state')?.code).toBe(
      'rollout_phase_mismatch',
    );
  });

  it('accepts a current full-access trial after Checkout', () => {
    const input = darkInput();
    input.phase = 'checkout';
    const billing = input.billing.body as any;
    billing.checkout_enabled = true;
    billing.trial_available = false;
    billing.entitlement = {
      status: 'trialing',
      access_state: 'trial',
      current_period_start: '2026-08-22T00:00:00.000Z',
      current_period_end: '2026-08-29T00:00:00.000Z',
      trial_started_at: '2026-08-22T00:00:00.000Z',
      trial_ends_at: '2026-08-29T00:00:00.000Z',
      cancel_at_period_end: false,
      grace_until: null,
    };
    billing.access = {
      source: 'subscription',
      access_state: 'trial',
      current_period_start: billing.entitlement.current_period_start,
      current_period_end: billing.entitlement.current_period_end,
    };
    const component = (input.operations.body as any).components[0];
    component.state = 'ok';
    component.disabledCode = null;
    component.lastSuccessAt = '2026-08-22T11:00:00.000Z';

    expect(evaluatePaidV1Acceptance(input).ok).toBe(true);
  });
});
