import {
  ARCOPS_GROWTH_CURRENCY,
  ARCOPS_GROWTH_MONTHLY_AMOUNT_CENTS,
  ARCOPS_GROWTH_PLAN_CODE,
  ARCOPS_GROWTH_TRIAL_MAX_DAYS,
} from './contracts';

export type PaidV1AcceptancePhase = 'foundation' | 'dark' | 'checkout' | 'enforced';

export type PaidV1AcceptanceCheckName =
  | 'liveness'
  | 'deployed_build'
  | 'operations_readback'
  | 'billing_readback'
  | 'billing_response_contract'
  | 'plan_contract'
  | 'rollout_state'
  | 'entitlement_state'
  | 'reconcile_state';

export interface PaidV1AcceptanceCheck {
  name: PaidV1AcceptanceCheckName;
  ok: boolean;
  code: string;
}

export interface PaidV1AcceptanceInput {
  phase: PaidV1AcceptancePhase;
  expectedBuild: string;
  health: {
    status: number;
    body: string | null;
    build: string | null;
  };
  operations: {
    status: number;
    body: unknown;
    build: string | null;
  };
  billing: {
    status: number;
    body: unknown;
  };
  now?: Date;
}

export interface PaidV1AcceptanceReport {
  ok: boolean;
  phase: PaidV1AcceptancePhase;
  checks: PaidV1AcceptanceCheck[];
}

const BILLING_KEYS = [
  'plan',
  'trial_available',
  'checkout_enabled',
  'enforcement_enabled',
  'configured',
  'access',
  'entitlement',
] as const;
const PLAN_KEYS = ['code', 'amount_cents', 'currency', 'interval', 'trial_days'] as const;
const ENTITLEMENT_KEYS = [
  'status',
  'access_state',
  'current_period_start',
  'current_period_end',
  'trial_started_at',
  'trial_ends_at',
  'cancel_at_period_end',
  'grace_until',
] as const;
const ACCESS_KEYS = [
  'source',
  'access_state',
  'current_period_start',
  'current_period_end',
] as const;

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function hasExactKeys(value: Record<string, unknown> | null, expected: readonly string[]): boolean {
  if (!value) return false;
  const actual = Object.keys(value).sort();
  return (
    actual.length === expected.length &&
    [...expected].sort().every((key, index) => actual[index] === key)
  );
}

function validIsoDate(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString() !== value ? null : parsed;
}

function check(
  name: PaidV1AcceptanceCheckName,
  ok: boolean,
  passCode: string,
  failCode: string,
): PaidV1AcceptanceCheck {
  return { name, ok, code: ok ? passCode : failCode };
}

export function evaluatePaidV1Acceptance(input: PaidV1AcceptanceInput): PaidV1AcceptanceReport {
  const billing = record(input.billing.body);
  const plan = record(billing?.plan);
  const access = record(billing?.access);
  const entitlementValue = billing?.entitlement;
  const entitlement = record(entitlementValue);
  const operations = record(input.operations.body);
  const components = Array.isArray(operations?.components) ? operations.components : [];
  const reconcile =
    components.map(record).find((component) => component?.name === 'platform-billing-reconcile') ??
    null;
  const now = input.now ?? new Date();

  const liveness = input.health.status === 200 && input.health.body === 'ok';
  const deployedBuild =
    /^[a-f0-9]{40}$/.test(input.expectedBuild) &&
    input.health.build === input.expectedBuild &&
    input.operations.build === input.expectedBuild;
  const operationsReadback = input.operations.status === 200 && operations?.status === 'ok';
  const billingReadback = input.billing.status === 200;
  const responseContract =
    hasExactKeys(billing, BILLING_KEYS) &&
    hasExactKeys(plan, PLAN_KEYS) &&
    hasExactKeys(access, ACCESS_KEYS) &&
    (entitlementValue === null || hasExactKeys(entitlement, ENTITLEMENT_KEYS));
  const planContract =
    plan?.code === ARCOPS_GROWTH_PLAN_CODE &&
    plan.amount_cents === ARCOPS_GROWTH_MONTHLY_AMOUNT_CENTS &&
    plan.currency === ARCOPS_GROWTH_CURRENCY &&
    plan.interval === 'month' &&
    plan.trial_days === ARCOPS_GROWTH_TRIAL_MAX_DAYS;

  const expectedCheckout = input.phase === 'checkout' || input.phase === 'enforced';
  const expectedEnforcement = input.phase === 'enforced';
  const expectedConfigured = input.phase !== 'foundation';
  const rolloutState =
    billing?.configured === expectedConfigured &&
    billing.checkout_enabled === expectedCheckout &&
    billing.enforcement_enabled === expectedEnforcement;

  let entitlementState =
    entitlementValue === null &&
    access?.source === 'none' &&
    access.access_state === 'required' &&
    billing?.trial_available === true &&
    access.current_period_start === null &&
    access.current_period_end === null;
  if (input.phase === 'checkout' || input.phase === 'enforced') {
    const periodStart = validIsoDate(entitlement?.current_period_start);
    const periodEnd = validIsoDate(entitlement?.current_period_end);
    const accessPeriodStart = validIsoDate(access?.current_period_start);
    const accessPeriodEnd = validIsoDate(access?.current_period_end);
    const trialStart = validIsoDate(entitlement?.trial_started_at);
    const trialEnd = validIsoDate(entitlement?.trial_ends_at);
    const subscriptionStateValid =
      entitlement?.status === 'trialing'
        ? entitlement.access_state === 'trial' &&
          trialStart !== null &&
          trialEnd !== null &&
          trialStart < trialEnd &&
          trialEnd > now
        : entitlement?.status === 'active'
          ? entitlement.access_state === 'active' &&
            ((trialStart === null && trialEnd === null) ||
              (trialStart !== null && trialEnd !== null && trialStart < trialEnd))
          : false;
    entitlementState =
      subscriptionStateValid &&
      billing?.trial_available === false &&
      access?.source === 'subscription' &&
      entitlement !== null &&
      access.access_state === entitlement?.access_state &&
      typeof entitlement.cancel_at_period_end === 'boolean' &&
      entitlement.grace_until === null &&
      periodStart !== null &&
      periodEnd !== null &&
      accessPeriodStart?.getTime() === periodStart.getTime() &&
      accessPeriodEnd?.getTime() === periodEnd.getTime() &&
      periodStart < periodEnd &&
      periodEnd > now;
  }

  const reconcileState =
    input.phase === 'foundation' || input.phase === 'dark'
      ? reconcile?.state === 'disabled' && reconcile.disabledCode === 'kill_switch'
      : reconcile?.state === 'ok' &&
        reconcile.lastSuccessAt !== null &&
        reconcile.consecutiveFailures === 0;

  const checks = [
    check('liveness', liveness, 'healthz_ok', 'healthz_failed'),
    check('deployed_build', deployedBuild, 'build_verified', 'build_mismatch'),
    check(
      'operations_readback',
      operationsReadback,
      'operations_ok',
      'operations_degraded_or_unavailable',
    ),
    check('billing_readback', billingReadback, 'billing_read_ok', 'billing_read_failed'),
    check(
      'billing_response_contract',
      responseContract,
      'billing_response_minimal',
      'billing_response_contract_mismatch',
    ),
    check('plan_contract', planContract, 'plan_verified', 'plan_mismatch'),
    check('rollout_state', rolloutState, 'rollout_phase_verified', 'rollout_phase_mismatch'),
    check('entitlement_state', entitlementState, 'entitlement_verified', 'entitlement_mismatch'),
    check('reconcile_state', reconcileState, 'reconcile_verified', 'reconcile_not_ready'),
  ];

  return {
    ok: checks.every((item) => item.ok),
    phase: input.phase,
    checks,
  };
}
