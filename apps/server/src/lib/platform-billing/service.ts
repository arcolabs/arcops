import Stripe from 'stripe';

import { TenantDB, TenantError } from '@/lib/db/tenant';
import {
  applyWorkspaceCreditTopup,
  disableWorkspaceAutoTopupServerSide,
  readWorkspaceUsageAndSettings,
  type WorkspaceCustomSettings,
  type WorkspaceUsageSnapshot,
} from '@/lib/workspace-onboarding';
import {
  platformAccessGrantPeriod,
  type PlatformAccessGrantKind,
  type PlatformAccessGrantPeriod,
} from './access-grants';
import {
  ARCOPS_GROWTH_CURRENCY,
  ARCOPS_GROWTH_PLAN_CODE,
  ARCOPS_GROWTH_TRIAL_FREE_DELIVERABLES,
  ARCOPS_GROWTH_TRIAL_MAX_DAYS,
  ARCOPS_PAST_DUE_GRACE_MS,
  ARCOPS_V2_PLAN_CODE,
  ARCOPS_V2_TOOL_CREDIT_PACK_DOLLARS,
  ARCOPS_V2_TRIAL_DAYS,
  assertPlatformPlanPrice,
  assertPlatformV2PlanPrice,
  buildToolCreditTopupIdempotencyKey,
  decidePaidAction,
  dueV2BundledCreditCycles,
  entitlementAccessState,
  missingPlatformBillingConfig,
  normalizeTopupIdempotencyKey,
  parseComplimentaryOrgIds,
  PLATFORM_BILLING_EVENT_TYPES,
  PlatformBillingContractError,
  readPlatformBillingConfig,
  resolveLegacyStarterV2MonthlyPriceIds,
  resolveLegacyStudioV2MonthlyPriceIds,
  resolvePlatformV2TierAndIntervalFromPriceId,
  resolveSelfHostedToolMode,
  resolveWorkspaceV2TierMeta,
  snapshotGrowthSubscription,
  snapshotPlatformV2Subscription,
  subscriptionIdFromPlatformEvent,
  validateToolCreditTopupCents,
  validateToolCreditTopupDollars,
  type EntitlementAccessState,
  type PlatformBillingAnyPlanTier,
  type PlatformBillingCapability,
  type PlatformBillingConfig,
  type PlatformBillingInterval,
  type PlatformBillingPlanTier,
  type PlatformBillingV2PlanTier,
  type WorkspacePlanTierV2,
  type WorkspaceTierMetaV2,
} from './contracts';
import {
  sendPlatformPaymentFailedEmail,
  type PlatformPaymentFailedEmail,
} from './notification-email';

export class PlatformBillingError extends Error {
  constructor(
    public readonly code: string,
    public readonly httpStatus: number,
    public readonly retryable = false,
  ) {
    super(code);
    this.name = 'PlatformBillingError';
  }
}

function configured(
  capability: PlatformBillingCapability,
  config: PlatformBillingConfig = readPlatformBillingConfig(),
): PlatformBillingConfig & {
  secretKey: string;
  appUrl: string;
} {
  const missing = missingPlatformBillingConfig(config, capability);
  if (missing.length > 0) throw new PlatformBillingError('platform_billing_unconfigured', 503);
  return config as PlatformBillingConfig & {
    secretKey: string;
    appUrl: string;
  };
}

function stripeClient(config: PlatformBillingConfig & { secretKey: string }): Stripe {
  return new Stripe(config.secretKey, { maxNetworkRetries: 2, timeout: 10_000 });
}

function dateFromUnix(seconds: number): Date {
  return new Date(seconds * 1_000);
}

function errorCode(error: unknown): string {
  if (error instanceof PlatformBillingContractError) return error.code;
  if (error instanceof PlatformBillingError) return error.code;
  if (error instanceof TenantError) return error.code;
  return 'platform_billing_processing_failed';
}

function persistenceError(error: unknown): PlatformBillingError | null {
  if (!(error instanceof TenantError)) return null;
  if (error.code === 'tenant_bootstrap_pending') {
    return new PlatformBillingError('platform_billing_unconfigured', 503);
  }
  return new PlatformBillingError(error.code, error.httpStatus);
}

export interface PlatformBillingV2View {
  enabled: true;
  trial_days: typeof ARCOPS_V2_TRIAL_DAYS;
  permanent_free_cloud_tier: true;
  self_hosted: boolean;
  unlimited_bypass: boolean;
  tool_proxy_configured: boolean;
  tool_url: string;
  topup_packs_enabled: boolean;
  topup_pack_dollars: readonly number[];
  active_tier: WorkspacePlanTierV2 | null;
  active_interval: PlatformBillingInterval | null;
  tiers: {
    cloud_free: WorkspaceTierMetaV2;
    starter_v2: WorkspaceTierMetaV2;
    growth_v2: WorkspaceTierMetaV2;
    studio_v2: WorkspaceTierMetaV2;
  };
}

export interface PlatformBillingView {
  plan: {
    code: typeof ARCOPS_GROWTH_PLAN_CODE;
    amount_cents: 9900;
    currency: 'usd';
    interval: 'month';
    trial_days: 30;
  };
  trial_available: boolean;
  checkout_enabled: boolean;
  enforcement_enabled: boolean;
  configured: boolean;
  access: {
    source: 'none' | 'subscription' | PlatformAccessGrantKind;
    access_state: EntitlementAccessState;
    current_period_start: string | null;
    current_period_end: string | null;
  };
  entitlement: null | {
    status: string;
    access_state: EntitlementAccessState;
    current_period_start: string | null;
    current_period_end: string | null;
    trial_started_at: string | null;
    trial_ends_at: string | null;
    cancel_at_period_end: boolean;
    grace_until: string | null;
  };
  workspace_settings?: WorkspaceCustomSettings;
  workspace_usage?: WorkspaceUsageSnapshot;
  v2?: PlatformBillingV2View;
}

function isStarterPriceId(
  config: PlatformBillingConfig,
  stripePriceId: string | null | undefined,
): boolean {
  if (!stripePriceId) return false;
  if (config.starterMonthlyPriceId && stripePriceId === config.starterMonthlyPriceId) return true;
  if (config.starterV2MonthlyPriceId && stripePriceId === config.starterV2MonthlyPriceId) {
    return true;
  }
  if (config.starterV2AnnualPriceId && stripePriceId === config.starterV2AnnualPriceId) {
    return true;
  }
  return resolveLegacyStarterV2MonthlyPriceIds(config).includes(stripePriceId);
}

const V2_TIER_RANK: Record<WorkspacePlanTierV2, number> = {
  cloud_free: 0,
  starter_v2: 1,
  growth_v2: 2,
  studio_v2: 3,
};

async function resolveOrgActiveV2Price(
  orgId: string,
  config: PlatformBillingConfig,
  now: Date,
  opts?: { swallowErrors?: boolean },
): Promise<{
  planTier: PlatformBillingV2PlanTier;
  interval: PlatformBillingInterval;
  legacyGrandfathered: boolean;
  stripePriceId: string;
} | null> {
  if (!config.billingV2Enabled) return null;
  try {
    const tdb = TenantDB.forOrg(orgId);
    const orgSites = await tdb.listSitesWithSignals({ includeArchived: true });
    if (orgSites.length === 0) return null;
    const rows = await Promise.all(orgSites.map((s) => tdb.platformBillingEntitlement(s.id)));
    let best: {
      planTier: PlatformBillingV2PlanTier;
      interval: PlatformBillingInterval;
      legacyGrandfathered: boolean;
      stripePriceId: string;
    } | null = null;
    for (const row of rows) {
      if (!row?.stripePriceId) continue;
      const state = entitlementAccessState(row, now);
      if (state !== 'active' && state !== 'grace' && state !== 'trial') continue;
      const resolved = resolvePlatformV2TierAndIntervalFromPriceId(config, row.stripePriceId);
      if (!resolved) continue;
      if (!best || V2_TIER_RANK[resolved.planTier] > V2_TIER_RANK[best.planTier]) {
        best = { ...resolved, stripePriceId: row.stripePriceId };
      }
    }
    return best;
  } catch (error) {
    if (opts?.swallowErrors) return null;
    throw error;
  }
}

function normalizeV2WorkspaceUsage(input: {
  usage: WorkspaceUsageSnapshot;
  v2: PlatformBillingV2View;
  legacyGrandfathered: boolean;
}): WorkspaceUsageSnapshot {
  const tier = input.v2.active_tier;
  if (!tier) return input.usage;
  const meta = input.v2.tiers[tier];
  const normalizedPlanTier: 'free_trial' | 'starter' | 'pro' =
    tier === 'cloud_free' ? 'free_trial' : tier === 'starter_v2' ? 'starter' : 'pro';
  const normalizedPriceCents =
    tier === 'cloud_free'
      ? 0
      : input.v2.active_interval === 'year'
        ? meta.plan_price_annual_monthly_cents
        : input.legacyGrandfathered && input.usage.plan_price_monthly_cents > 0
          ? input.usage.plan_price_monthly_cents
          : meta.plan_price_monthly_cents;
  return {
    ...input.usage,
    plan_tier: normalizedPlanTier,
    plan_name: meta.plan_name,
    product_limit: meta.product_limit,
    plan_price_monthly_cents: normalizedPriceCents,
  };
}

function buildPlatformBillingV2View(input: {
  config: PlatformBillingConfig;
  orgId: string;
  accessState: EntitlementAccessState;
  stripePriceId?: string | null;
  usagePlanTier?: 'free_trial' | 'starter' | 'pro';
  usagePlanName?: string;
  allowUsageFallback?: boolean;
}): PlatformBillingV2View | undefined {
  if (!input.config.billingV2Enabled) return undefined;
  const selfHostedMode = resolveSelfHostedToolMode();
  let activeTier: WorkspacePlanTierV2 = 'cloud_free';
  let activeInterval: PlatformBillingInterval | null = null;
  if (input.accessState === 'active' || input.accessState === 'grace') {
    const resolvedByPrice = resolvePlatformV2TierAndIntervalFromPriceId(
      input.config,
      input.stripePriceId,
    );
    if (resolvedByPrice) {
      activeTier = resolvedByPrice.planTier;
      activeInterval = resolvedByPrice.interval;
    } else if (input.allowUsageFallback) {
      if (input.usagePlanName === 'Studio' || input.usagePlanName === 'Ultra') {
        activeTier = 'studio_v2';
        activeInterval = 'month';
      } else if (input.usagePlanName === 'Growth') {
        activeTier = 'growth_v2';
        activeInterval = 'month';
      } else if (input.usagePlanName === 'Starter' || input.usagePlanTier === 'starter') {
        activeTier = 'starter_v2';
        activeInterval = 'month';
      } else if (input.usagePlanTier === 'pro') {
        activeTier = 'studio_v2';
        activeInterval = 'month';
      }
    }
  }
  return {
    enabled: true,
    trial_days: ARCOPS_V2_TRIAL_DAYS,
    permanent_free_cloud_tier: true,
    self_hosted: selfHostedMode.selfHosted,
    unlimited_bypass: selfHostedMode.unlimitedServerBypass,
    tool_proxy_configured: selfHostedMode.toolProxyConfigured,
    tool_url: selfHostedMode.toolUrl,
    topup_packs_enabled: input.config.checkoutEnabled,
    topup_pack_dollars: [...ARCOPS_V2_TOOL_CREDIT_PACK_DOLLARS],
    active_tier: activeTier,
    active_interval: activeInterval,
    tiers: {
      cloud_free: resolveWorkspaceV2TierMeta('cloud_free', input.orgId),
      starter_v2: resolveWorkspaceV2TierMeta('starter_v2', input.orgId),
      growth_v2: resolveWorkspaceV2TierMeta('growth_v2', input.orgId),
      studio_v2: resolveWorkspaceV2TierMeta('studio_v2', input.orgId),
    },
  };
}

export async function readPlatformBillingView(
  orgId: string,
  siteId: number,
  now: Date = new Date(),
): Promise<PlatformBillingView> {
  const config = readPlatformBillingConfig();
  const tdb = TenantDB.forOrg(orgId);
  const [row, grant] = await Promise.all([
    tdb.platformBillingEntitlement(siteId),
    tdb.platformActiveAccessGrant(siteId, now),
  ]);
  const access = resolvePlatformAccess(row, grant, now);
  const hasComplimentaryOrgGrant = parseComplimentaryOrgIds(
    process.env.ARCOPS_COMPLIMENTARY_ORG_IDS,
  ).has(orgId);
  const effectiveAccess: PlatformBillingView['access'] =
    access.source === 'none' && hasComplimentaryOrgGrant
      ? {
          source: 'complimentary',
          access_state: 'active',
          current_period_start: null,
          current_period_end: null,
        }
      : {
          source: access.source,
          access_state: access.accessState,
          current_period_start: access.period?.start.toISOString() ?? null,
          current_period_end: access.period?.end.toISOString() ?? null,
        };
  const hasActivePaidOrGrantedAccess =
    effectiveAccess.access_state === 'active' ||
    effectiveAccess.access_state === 'trial' ||
    effectiveAccess.access_state === 'grace' ||
    effectiveAccess.source === 'internal' ||
    effectiveAccess.source === 'complimentary';
  const activePaidPlanTier: PlatformBillingPlanTier | null =
    access.source === 'subscription' && ['active', 'trial', 'grace'].includes(access.accessState)
      ? isStarterPriceId(config, row?.stripePriceId)
        ? 'starter'
        : 'pro'
      : null;
  const workspaceMeta = await readWorkspaceUsageAndSettings(
    orgId,
    now,
    hasActivePaidOrGrantedAccess,
    activePaidPlanTier,
  ).catch(() => null);
  const resolvedRowPrice =
    config.billingV2Enabled &&
    (effectiveAccess.access_state === 'active' || effectiveAccess.access_state === 'grace')
      ? resolvePlatformV2TierAndIntervalFromPriceId(config, row?.stripePriceId ?? null)
      : null;
  const orgV2Price =
    config.billingV2Enabled && !resolvedRowPrice
      ? await resolveOrgActiveV2Price(orgId, config, now, { swallowErrors: true })
      : null;
  const effectiveV2StripePriceId =
    resolvedRowPrice && row?.stripePriceId
      ? row.stripePriceId
      : (orgV2Price?.stripePriceId ?? row?.stripePriceId ?? null);
  const effectiveV2AccessState: EntitlementAccessState =
    effectiveAccess.access_state === 'active' || effectiveAccess.access_state === 'grace'
      ? effectiveAccess.access_state
      : orgV2Price
        ? 'active'
        : effectiveAccess.access_state;
  const isGrantedNonSub =
    effectiveAccess.source === 'internal' || effectiveAccess.source === 'complimentary';
  const v2 = buildPlatformBillingV2View({
    config,
    orgId,
    accessState: effectiveV2AccessState,
    stripePriceId: effectiveV2StripePriceId,
    usagePlanTier: workspaceMeta?.usage.plan_tier,
    usagePlanName: workspaceMeta?.usage.plan_name,
    allowUsageFallback: isGrantedNonSub,
  });
  const normalizedWorkspaceUsage: WorkspaceUsageSnapshot | undefined = workspaceMeta
    ? v2
      ? normalizeV2WorkspaceUsage({
          usage: workspaceMeta.usage,
          v2,
          legacyGrandfathered: Boolean(
            resolvedRowPrice?.legacyGrandfathered ?? orgV2Price?.legacyGrandfathered,
          ),
        })
      : workspaceMeta.usage
    : undefined;
  return {
    plan: {
      code: ARCOPS_GROWTH_PLAN_CODE,
      amount_cents: 9900,
      currency: 'usd',
      interval: 'month',
      trial_days: ARCOPS_GROWTH_TRIAL_MAX_DAYS,
    },
    trial_available: false,
    checkout_enabled: hasComplimentaryOrgGrant && !row ? false : config.checkoutEnabled,
    enforcement_enabled: config.enforcementEnabled,
    configured: missingPlatformBillingConfig(config, 'checkout').length === 0,
    access: effectiveAccess,
    entitlement: row
      ? {
          status: row.subscriptionStatus,
          access_state: entitlementAccessState(row, now),
          current_period_start: row.currentPeriodStart?.toISOString() ?? null,
          current_period_end: row.currentPeriodEnd?.toISOString() ?? null,
          trial_started_at: row.trialStartedAt?.toISOString() ?? null,
          trial_ends_at: row.trialEndsAt?.toISOString() ?? null,
          cancel_at_period_end: row.cancelAtPeriodEnd,
          grace_until: row.graceUntil?.toISOString() ?? null,
        }
      : null,
    ...(workspaceMeta && normalizedWorkspaceUsage
      ? {
          workspace_settings: workspaceMeta.settings,
          workspace_usage: normalizedWorkspaceUsage,
        }
      : {}),
    ...(v2 ? { v2 } : {}),
  };
}

export async function readWorkspacePlatformBillingView(
  orgId: string,
  now: Date = new Date(),
  deps: {
    readWorkspaceUsageAndSettingsFn?: typeof readWorkspaceUsageAndSettings;
  } = {},
): Promise<PlatformBillingView> {
  const config = readPlatformBillingConfig();
  const hasComplimentaryOrgGrant = parseComplimentaryOrgIds(
    process.env.ARCOPS_COMPLIMENTARY_ORG_IDS,
  ).has(orgId);
  const readUsageFn = deps.readWorkspaceUsageAndSettingsFn ?? readWorkspaceUsageAndSettings;
  const workspaceMeta = await readUsageFn(orgId, now, hasComplimentaryOrgGrant, null, {
    readOnly: true,
  }).catch(() => null);
  const resolvedTier = workspaceMeta?.usage.plan_tier ?? 'free_trial';
  const isComplimentaryGrant =
    hasComplimentaryOrgGrant || Boolean(workspaceMeta?.usage.is_complimentary);
  const access: PlatformBillingView['access'] = isComplimentaryGrant
    ? {
        source: 'complimentary',
        access_state: 'active',
        current_period_start: null,
        current_period_end: null,
      }
    : resolvedTier !== 'free_trial'
      ? {
          source: 'subscription',
          access_state: 'active',
          current_period_start: null,
          current_period_end: null,
        }
      : {
          source: 'none',
          access_state: 'required',
          current_period_start: null,
          current_period_end: null,
        };
  const orgV2Price =
    config.billingV2Enabled && !deps.readWorkspaceUsageAndSettingsFn
      ? await resolveOrgActiveV2Price(orgId, config, now, { swallowErrors: true })
      : null;
  const v2 = buildPlatformBillingV2View({
    config,
    orgId,
    accessState: orgV2Price ? 'active' : access.access_state,
    stripePriceId: orgV2Price?.stripePriceId ?? null,
    usagePlanTier: resolvedTier,
    usagePlanName: workspaceMeta?.usage.plan_name,
    allowUsageFallback: isComplimentaryGrant || Boolean(deps.readWorkspaceUsageAndSettingsFn),
  });
  const normalizedWorkspaceUsage =
    workspaceMeta && v2
      ? normalizeV2WorkspaceUsage({
          usage: workspaceMeta.usage,
          v2,
          legacyGrandfathered: Boolean(orgV2Price?.legacyGrandfathered),
        })
      : workspaceMeta?.usage;
  return {
    plan: {
      code: ARCOPS_GROWTH_PLAN_CODE,
      amount_cents: 9900,
      currency: 'usd',
      interval: 'month',
      trial_days: ARCOPS_GROWTH_TRIAL_MAX_DAYS,
    },
    trial_available: false,
    checkout_enabled: isComplimentaryGrant ? false : config.checkoutEnabled,
    enforcement_enabled: config.enforcementEnabled,
    configured: missingPlatformBillingConfig(config, 'checkout').length === 0,
    access,
    entitlement: null,
    ...(workspaceMeta && normalizedWorkspaceUsage
      ? {
          workspace_settings: workspaceMeta.settings,
          workspace_usage: normalizedWorkspaceUsage,
        }
      : {}),
    ...(v2 ? { v2 } : {}),
  };
}

type ResolvedPlatformAccess = {
  source: 'none' | 'subscription' | PlatformAccessGrantKind;
  accessState: EntitlementAccessState;
  period: PlatformAccessGrantPeriod | null;
};

function resolvePlatformAccess(
  entitlement: Awaited<ReturnType<TenantDB['platformBillingEntitlement']>>,
  grant: Awaited<ReturnType<TenantDB['platformActiveAccessGrant']>>,
  now: Date,
): ResolvedPlatformAccess {
  const subscriptionState = entitlementAccessState(entitlement, now);
  if (
    entitlement &&
    (subscriptionState === 'trial' ||
      subscriptionState === 'active' ||
      subscriptionState === 'grace')
  ) {
    return {
      source: 'subscription',
      accessState: subscriptionState,
      period:
        entitlement.currentPeriodStart && entitlement.currentPeriodEnd
          ? { start: entitlement.currentPeriodStart, end: entitlement.currentPeriodEnd }
          : null,
    };
  }
  const grantPeriod = grant ? platformAccessGrantPeriod(grant, now) : null;
  if (grant && grantPeriod) {
    return { source: grant.kind, accessState: 'active', period: grantPeriod };
  }
  return {
    source: entitlement ? 'subscription' : 'none',
    accessState: subscriptionState,
    period:
      entitlement?.currentPeriodStart && entitlement.currentPeriodEnd
        ? { start: entitlement.currentPeriodStart, end: entitlement.currentPeriodEnd }
        : null,
  };
}

export type PlatformExecutionGate =
  | {
      allowed: true;
      accessSource: ResolvedPlatformAccess['source'];
      accessState: EntitlementAccessState;
      periodEnd: Date | null;
    }
  | {
      allowed: false;
      code: 'subscription_required' | 'billing_past_due';
      accessSource: ResolvedPlatformAccess['source'];
      accessState: EntitlementAccessState;
      periodEnd: Date | null;
    };

export async function readPlatformExecutionGate(
  orgId: string,
  siteId: number,
  now: Date = new Date(),
  config: PlatformBillingConfig = readPlatformBillingConfig(),
): Promise<PlatformExecutionGate> {
  const tdb = TenantDB.forOrg(orgId);
  const [entitlement, grant] = await Promise.all([
    tdb.platformBillingEntitlement(siteId),
    tdb.platformActiveAccessGrant(siteId, now),
  ]);
  const access = resolvePlatformAccess(entitlement, grant, now);
  const decision = decidePaidAction({
    action: 'execute',
    entitlement: entitlement ?? null,
    enforcementEnabled: config.enforcementEnabled,
    now,
  });
  const base = {
    accessSource: access.source,
    accessState: access.accessState,
    periodEnd: access.period?.end ?? null,
  };
  if (!config.enforcementEnabled) {
    return { ...base, allowed: true };
  }
  if (!decision.allowed && access.source !== 'internal' && access.source !== 'complimentary') {
    if (config.starterMonthlyPriceId && !entitlement) {
      const ws = await readWorkspaceUsageAndSettings(orgId, now).catch(() => null);
      if (ws?.usage.plan_tier === 'pro' || ws?.usage.plan_tier === 'starter') {
        return {
          allowed: true,
          accessSource: 'subscription',
          accessState: 'active',
          periodEnd: null,
        };
      }
    }
    return { ...base, allowed: false, code: decision.errorCode! };
  }
  return { ...base, allowed: true };
}

export interface CheckoutSessionResult {
  id: string;
  url: string;
  expiresAt: Date;
  reused: boolean;
}

// First-party visitor identity handed over at checkout time. stripe-router
// resolves first/last touch from the Stripe customer's ts_* metadata, so this is
// the only path by which the arcops.cc tracker's visitor reaches billing.
export type CheckoutTracking = {
  visitorId?: string | null;
  sessionId?: string | null;
};

function trackingMetadata(tracking: CheckoutTracking | undefined): Record<string, string> {
  const metadata: Record<string, string> = {};
  if (tracking?.visitorId) metadata.ts_visitor_id = tracking.visitorId;
  if (tracking?.sessionId) metadata.ts_session_id = tracking.sessionId;
  return metadata;
}

export async function createPlatformCheckoutSession(input: {
  orgId: string;
  siteId: number;
  billingEmail: string;
  plan?: PlatformBillingAnyPlanTier;
  interval?: PlatformBillingInterval;
  tracking?: CheckoutTracking;
  stripe?: Stripe;
  config?: PlatformBillingConfig;
}): Promise<CheckoutSessionResult> {
  const config = configured('checkout', input.config);
  if (!config.checkoutEnabled) throw new PlatformBillingError('checkout_disabled', 503);

  const isV2 = Boolean(config.billingV2Enabled);
  const interval: PlatformBillingInterval = input.interval === 'year' ? 'year' : 'month';
  let targetPriceId: string | null | undefined;
  let v1Tier: PlatformBillingPlanTier = 'pro';
  let v2Tier: PlatformBillingV2PlanTier = 'starter_v2';

  if (isV2) {
    if (input.plan === 'starter' || input.plan === 'pro') {
      throw new PlatformBillingError('invalid_checkout_plan', 422);
    }
    v2Tier =
      input.plan === 'studio_v2'
        ? 'studio_v2'
        : input.plan === 'growth_v2'
          ? 'growth_v2'
          : 'starter_v2';
    targetPriceId =
      interval === 'year'
        ? v2Tier === 'studio_v2'
          ? config.studioV2AnnualPriceId
          : v2Tier === 'growth_v2'
            ? config.growthV2AnnualPriceId
            : config.starterV2AnnualPriceId
        : v2Tier === 'studio_v2'
          ? config.studioV2MonthlyPriceId
          : v2Tier === 'growth_v2'
            ? config.growthV2MonthlyPriceId
            : config.starterV2MonthlyPriceId;
  } else {
    if (
      input.plan === 'starter_v2' ||
      input.plan === 'growth_v2' ||
      input.plan === 'studio_v2' ||
      interval === 'year'
    ) {
      throw new PlatformBillingError('invalid_checkout_plan', 422);
    }
    v1Tier = input.plan === 'starter' ? 'starter' : 'pro';
    targetPriceId =
      v1Tier === 'starter' ? config.starterMonthlyPriceId : config.growthMonthlyPriceId;
  }

  if (!targetPriceId) {
    throw new PlatformBillingError('platform_billing_unconfigured', 503);
  }
  const stripe = input.stripe ?? stripeClient(config);
  const price = await stripe.prices.retrieve(targetPriceId);
  try {
    if (isV2) {
      assertPlatformV2PlanPrice(price, v2Tier, targetPriceId, interval);
    } else {
      assertPlatformPlanPrice(price, v1Tier, targetPriceId);
    }
  } catch (error) {
    throw new PlatformBillingError(errorCode(error), 503);
  }
  if (price.livemode !== config.expectedLivemode) {
    throw new PlatformBillingError('billing_livemode_mismatch', 503);
  }

  try {
    return await TenantDB.forOrg(input.orgId).createPlatformCheckout(
      input.siteId,
      input.billingEmail,
      {
        retrievePendingSession: async (sessionId) => {
          let pending: Stripe.Checkout.Session;
          try {
            pending = await stripe.checkout.sessions.retrieve(sessionId, {
              expand: ['line_items'],
            });
          } catch (err: unknown) {
            if (
              err &&
              typeof err === 'object' &&
              (err as { code?: string }).code === 'resource_missing'
            ) {
              return null;
            }
            throw err;
          }
          if (pending.status === 'complete') return { state: 'complete' };
          if (pending.status !== 'open' || !pending.url) return null;
          const lineItems = pending.line_items?.data;
          const lineItemPriceId =
            Array.isArray(lineItems) && lineItems.length === 1 ? lineItems[0]?.price?.id : null;
          const metaPriceId = pending.metadata?.arcops_price_id ?? null;
          // Require confirmed exact targetPriceId, tier, and interval match before reusing.
          // When the customer switches plan or billing interval while an earlier Checkout Session
          // is still open, explicitly expire the superseded Stripe Session first so two payable
          // subscription sessions can never coexist for the same Product.
          const matchesPending = (() => {
            if (lineItemPriceId) {
              if (lineItemPriceId !== targetPriceId) return false;
              if (metaPriceId && metaPriceId !== targetPriceId) return false;
            } else if (metaPriceId !== targetPriceId) {
              return false;
            }
            if (isV2) {
              if (pending.metadata?.arcops_plan_code !== ARCOPS_V2_PLAN_CODE) return false;
              const pendingV2Tier =
                pending.metadata?.arcops_plan_tier === 'studio_v2'
                  ? 'studio_v2'
                  : pending.metadata?.arcops_plan_tier === 'growth_v2'
                    ? 'growth_v2'
                    : 'starter_v2';
              if (pendingV2Tier !== v2Tier) return false;
              const pendingInterval: PlatformBillingInterval =
                pending.metadata?.arcops_interval === 'year' ? 'year' : 'month';
              if (pendingInterval !== interval) return false;
            } else {
              if (pending.metadata?.arcops_plan_code !== ARCOPS_GROWTH_PLAN_CODE) return false;
              const pendingTier =
                pending.metadata?.arcops_plan_tier === 'starter' ? 'starter' : 'pro';
              if (pendingTier !== v1Tier) return false;
            }
            return true;
          })();
          if (!matchesPending) {
            try {
              await stripe.checkout.sessions.expire(pending.id);
              return null;
            } catch (expireErr: unknown) {
              const refreshed = await stripe.checkout.sessions
                .retrieve(pending.id)
                .catch(() => null);
              if (refreshed?.status === 'complete') return { state: 'complete' };
              if (refreshed?.status === 'expired') return null;
              throw expireErr;
            }
          }
          return {
            state: 'open',
            session: {
              id: pending.id,
              url: pending.url,
              expiresAt: dateFromUnix(pending.expires_at),
            },
          };
        },
        createCustomer: async () => {
          const customer = await stripe.customers.create(
            {
              email: input.billingEmail,
              metadata: { arcops_org_id: input.orgId, ...trackingMetadata(input.tracking) },
            },
            { idempotencyKey: `arcops-platform-customer:${input.orgId}` },
          );
          return { id: customer.id };
        },
        // An existing customer keeps whatever metadata it was created with, and
        // the same org can be bought from a different browser next time, so
        // last-touch attribution is restated on every checkout.
        stampAttribution: async (customerId) => {
          const metadata = trackingMetadata(input.tracking);
          if (Object.keys(metadata).length === 0) return;
          await stripe.customers.update(customerId, { metadata });
        },
        createSession: async ({
          siteId,
          orgId,
          workspaceSlug,
          customerId,
          checkoutAttempt,
          trialEligible,
        }) => {
          const returnUrl = `${config.appUrl}/w/${encodeURIComponent(workspaceSlug)}/sites/${siteId}/calendar`;
          const metadata: Record<string, string> = isV2
            ? {
                arcops_site_id: String(siteId),
                arcops_org_id: orgId,
                arcops_plan_code: ARCOPS_V2_PLAN_CODE,
                arcops_plan_tier: v2Tier,
                arcops_interval: interval,
                arcops_price_id: targetPriceId,
                ...trackingMetadata(input.tracking),
              }
            : {
                arcops_site_id: String(siteId),
                arcops_org_id: orgId,
                arcops_plan_code: ARCOPS_GROWTH_PLAN_CODE,
                arcops_price_id: targetPriceId,
                ...(v1Tier === 'starter' ? { arcops_plan_tier: 'starter' } : {}),
                ...trackingMetadata(input.tracking),
              };
          // The live API accepts this field on the account's current Clover
          // version, while stripe-node's stable SessionCreateParams has not
          // exposed it yet. Keep the compatibility extension narrow so every
          // other Checkout field remains checked by the SDK type.
          const checkoutParams: Stripe.Checkout.SessionCreateParams & {
            managed_payments: { enabled: boolean };
          } = {
            mode: 'subscription',
            customer: customerId,
            payment_method_collection: 'always',
            client_reference_id: String(siteId),
            line_items: [{ price: targetPriceId, quantity: 1 }],
            allow_promotion_codes: false,
            // Stripe currently defaults new accounts into Managed Payments.
            // Arcops remains the merchant of record for this plan, so make the
            // choice explicit instead of inheriting an account-level preview.
            managed_payments: { enabled: false },
            billing_address_collection: 'auto',
            automatic_tax: { enabled: config.automaticTaxEnabled },
            customer_update: config.automaticTaxEnabled
              ? { address: 'auto', name: 'auto' }
              : undefined,
            consent_collection: { terms_of_service: 'required' },
            metadata,
            subscription_data: {
              metadata,
              ...(isV2 && trialEligible && ARCOPS_V2_TRIAL_DAYS > 0
                ? { trial_period_days: ARCOPS_V2_TRIAL_DAYS }
                : {}),
            },
            success_url: `${returnUrl}?billing=success&checkoutSession={CHECKOUT_SESSION_ID}`,
            cancel_url: `${returnUrl}?billing=canceled`,
          };
          const idempotencyKey = isV2
            ? `arcops-platform-checkout:v4:${siteId}:${checkoutAttempt}:${v2Tier}:${interval}`
            : v1Tier === 'starter'
              ? `arcops-platform-checkout:v3:${siteId}:${checkoutAttempt}:starter`
              : `arcops-platform-checkout:v3:${siteId}:${checkoutAttempt}`;
          const session = await stripe.checkout.sessions.create(checkoutParams, {
            idempotencyKey,
          });
          if (!session.url) {
            throw new PlatformBillingError('billing_checkout_url_missing', 502, true);
          }
          return {
            id: session.id,
            url: session.url,
            expiresAt: dateFromUnix(session.expires_at),
          };
        },
      },
    );
  } catch (error) {
    const mapped = persistenceError(error);
    if (mapped) throw mapped;
    throw error;
  }
}

export async function createPlatformTopupCheckoutSession(input: {
  orgId: string;
  siteId: number;
  billingEmail: string;
  amountDollars: number;
  idempotencyKey?: string;
  tracking?: CheckoutTracking;
  stripe?: Stripe;
  config?: PlatformBillingConfig;
}): Promise<CheckoutSessionResult> {
  const config = configured('checkout', input.config);
  if (!config.checkoutEnabled) throw new PlatformBillingError('checkout_disabled', 503);

  let validatedDollars: number;
  try {
    validatedDollars = validateToolCreditTopupDollars(input.amountDollars, {
      billingV2: Boolean(config.billingV2Enabled),
    });
  } catch (error) {
    throw new PlatformBillingError(errorCode(error), 422);
  }

  let normalizedClientKey: string | null = null;
  if (input.idempotencyKey !== undefined) {
    try {
      normalizedClientKey = normalizeTopupIdempotencyKey(input.idempotencyKey);
    } catch (error) {
      throw new PlatformBillingError(errorCode(error), 422);
    }
  }

  if (config.enforcementEnabled && !config.billingV2Enabled) {
    const { usage } = await readWorkspaceUsageAndSettings(input.orgId);
    if (usage.plan_tier === 'free_trial') {
      throw new PlatformBillingError('subscription_required', 402);
    }
  }

  const amountCents = validatedDollars * 100;
  const stripe = input.stripe ?? stripeClient(config);

  let legacyProductId: string | null = null;
  if (!config.billingV2Enabled) {
    const referencePriceId = config.growthMonthlyPriceId;
    if (!referencePriceId) {
      throw new PlatformBillingError('platform_billing_unconfigured', 503);
    }
    const referencePrice = await stripe.prices.retrieve(referencePriceId);
    legacyProductId =
      typeof referencePrice.product === 'string'
        ? referencePrice.product
        : (referencePrice.product?.id ?? null);
    if (!legacyProductId) {
      throw new PlatformBillingError('platform_billing_unconfigured', 503);
    }
  }

  const portalCtx = await TenantDB.forOrg(input.orgId)
    .platformBillingPortalContext(input.siteId)
    .catch(() => null);
  const workspaceSlug = portalCtx?.workspaceSlug || input.orgId;
  const returnUrl = `${config.appUrl}/w/${encodeURIComponent(workspaceSlug)}/sites/${input.siteId}/calendar`;
  const idempotencyKey = buildToolCreditTopupIdempotencyKey({
    orgId: input.orgId,
    siteId: input.siteId,
    amountCents,
    clientKey: normalizedClientKey,
  });
  const metadata: Record<string, string> = {
    arcops_kind: 'credit_topup',
    arcops_site_id: String(input.siteId),
    arcops_org_id: input.orgId,
    arcops_amount_cents: String(amountCents),
    arcops_topup_pack_dollars: String(validatedDollars),
    arcops_billing_version: config.billingV2Enabled ? 'v2' : 'v1',
    ...(normalizedClientKey ? { arcops_idempotency_key: normalizedClientKey } : {}),
    ...trackingMetadata(input.tracking),
  };
  const checkoutParams: Stripe.Checkout.SessionCreateParams & {
    managed_payments: { enabled: boolean };
  } = {
    mode: 'payment',
    ...(config.billingV2Enabled
      ? {
          // Restrict V2 one-time Tool Credit packs to instant-settlement cards so
          // checkout.session.completed always settles synchronously as paid.
          payment_method_types: ['card'] as Stripe.Checkout.SessionCreateParams.PaymentMethodType[],
        }
      : {}),
    ...(portalCtx?.customerId
      ? { customer: portalCtx.customerId }
      : { customer_email: input.billingEmail, customer_creation: 'always' }),
    client_reference_id: String(input.siteId),
    line_items: [
      {
        quantity: 1,
        price_data: config.billingV2Enabled
          ? {
              currency: ARCOPS_GROWTH_CURRENCY,
              unit_amount: amountCents,
              product_data: {
                name: `Arcops Managed Tool Credits ($${validatedDollars})`,
                description:
                  'One-time prepaid credits for DataForSEO, Ahrefs, and AI Search tools.',
              },
            }
          : {
              currency: ARCOPS_GROWTH_CURRENCY,
              unit_amount: amountCents,
              product: legacyProductId!,
            },
      },
    ],
    payment_intent_data: {
      ...(config.billingV2Enabled ? {} : { setup_future_usage: 'off_session' as const }),
      metadata,
    },
    managed_payments: { enabled: false },
    metadata,
    success_url: `${returnUrl}?billing=success&checkoutSession={CHECKOUT_SESSION_ID}`,
    cancel_url: `${returnUrl}?billing=canceled`,
  };
  const session = await stripe.checkout.sessions.create(checkoutParams, { idempotencyKey });
  if (!session.url) {
    throw new PlatformBillingError('billing_checkout_url_missing', 502, true);
  }
  return {
    id: session.id,
    url: session.url,
    expiresAt: dateFromUnix(session.expires_at),
    reused: false,
  };
}

export async function createPlatformPortalSession(input: {
  orgId: string;
  siteId: number;
  stripe?: Stripe;
  config?: PlatformBillingConfig;
}): Promise<{ url: string }> {
  const config = configured('portal', input.config);
  const stripe = input.stripe ?? stripeClient(config);
  const row = await TenantDB.forOrg(input.orgId).platformBillingPortalContext(input.siteId);
  if (!row) throw new PlatformBillingError('billing_customer_not_found', 404);
  const session = await stripe.billingPortal.sessions.create({
    customer: row.customerId,
    return_url: `${config.appUrl}/w/${encodeURIComponent(row.workspaceSlug)}/settings/billing?site=${input.siteId}`,
  });
  return { url: session.url };
}

export interface PlatformBillingInvoice {
  id: string;
  number: string | null;
  created_at: string;
  amount_cents: number;
  currency: string;
  status: Stripe.Invoice.Status | null;
  hosted_invoice_url: string | null;
  invoice_pdf: string | null;
}

function stripeDocumentUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Lists invoices for the current Website's exact Stripe subscription.
 * A workspace-level customer can own several Website subscriptions, so the
 * customer id alone is never a sufficient billing-history boundary.
 */
export async function listPlatformBillingInvoices(input: {
  orgId: string;
  siteId: number;
  stripe?: Stripe;
  config?: PlatformBillingConfig;
  limit?: number;
}): Promise<PlatformBillingInvoice[]> {
  const sourceConfig = input.config ?? readPlatformBillingConfig();
  if (!sourceConfig.secretKey) {
    throw new PlatformBillingError('platform_billing_unconfigured', 503);
  }
  const config = sourceConfig as PlatformBillingConfig & { secretKey: string };
  const row = await TenantDB.forOrg(input.orgId).platformBillingPortalContext(input.siteId);
  if (!row) return [];
  if (!row.subscriptionId) return [];

  try {
    const stripe = input.stripe ?? stripeClient(config);
    const invoices = await stripe.invoices.list({
      customer: row.customerId,
      subscription: row.subscriptionId,
      limit: Math.min(Math.max(input.limit ?? 12, 1), 24),
    });
    return invoices.data.map((invoice) => {
      if (invoice.livemode !== config.expectedLivemode) {
        throw new PlatformBillingError('billing_livemode_mismatch', 409);
      }
      return {
        id: invoice.id,
        number: invoice.number,
        created_at: dateFromUnix(invoice.created).toISOString(),
        amount_cents: invoice.amount_due,
        currency: invoice.currency,
        status: invoice.status,
        hosted_invoice_url: stripeDocumentUrl(invoice.hosted_invoice_url),
        invoice_pdf: stripeDocumentUrl(invoice.invoice_pdf),
      };
    });
  } catch (error) {
    if (error instanceof PlatformBillingError) throw error;
    const mapped = persistenceError(error);
    if (mapped) throw mapped;
    throw new PlatformBillingError('platform_billing_provider_unavailable', 503, true);
  }
}

async function finalizeEvent(
  stripeEventId: string,
  update: {
    status: 'processed' | 'ignored' | 'failed' | 'rejected';
    orgId?: string;
    siteId?: number;
    stripeSubscriptionId?: string;
    errorCode?: string;
  },
): Promise<void> {
  await TenantDB.finalizePlatformBillingEvent(stripeEventId, update);
}

export interface PlatformWebhookResult {
  status: 'processed' | 'ignored' | 'rejected';
  duplicate: boolean;
  ignored?: true;
  reason?: 'non_subscription_event';
}

export async function applyVerifiedToolCreditTopup(input: {
  orgId: string;
  expectedOrgId?: string;
  checkoutSessionId: string;
  amountCents: number;
  amountTotalCents?: number | null;
  packDollars?: number | null;
  currency?: string | null;
  billingVersion?: string | null;
  paymentStatus: string | null;
  sessionStatus?: string | null;
  livemode: boolean;
  config?: PlatformBillingConfig;
  applyTopupFn?: (
    orgId: string,
    checkoutSessionId: string,
    amountCents: number,
  ) => Promise<{ applied: boolean; creditsBalanceCents: number }>;
}): Promise<{ applied: boolean; duplicate: boolean; creditsBalanceCents: number }> {
  const config = input.config ?? readPlatformBillingConfig();
  if (input.livemode !== config.expectedLivemode) {
    throw new PlatformBillingError('billing_livemode_mismatch', 409);
  }
  if (!input.orgId || !input.checkoutSessionId) {
    throw new PlatformBillingError('billing_topup_identity_invalid', 409);
  }
  if (input.expectedOrgId !== undefined && input.expectedOrgId !== input.orgId) {
    throw new PlatformBillingError('billing_topup_org_mismatch', 409);
  }
  if (input.paymentStatus !== 'paid') {
    throw new PlatformBillingError('topup_payment_not_paid', 409);
  }
  if (
    input.sessionStatus !== undefined &&
    input.sessionStatus !== null &&
    input.sessionStatus !== 'complete'
  ) {
    throw new PlatformBillingError('topup_session_incomplete', 409);
  }
  const sessionUsesV2 =
    input.billingVersion === 'v2'
      ? true
      : input.billingVersion === 'v1'
        ? false
        : Boolean(config.billingV2Enabled) && input.billingVersion === undefined;
  const normalizedCurrency =
    typeof input.currency === 'string' ? input.currency.trim().toLowerCase() : null;
  if (
    (normalizedCurrency !== null && normalizedCurrency !== ARCOPS_GROWTH_CURRENCY) ||
    (sessionUsesV2 && normalizedCurrency !== ARCOPS_GROWTH_CURRENCY)
  ) {
    throw new PlatformBillingError('topup_currency_mismatch', 409);
  }
  if (sessionUsesV2) {
    try {
      validateToolCreditTopupCents(input.amountCents, { billingV2: true });
    } catch (error) {
      throw new PlatformBillingError(errorCode(error), 422);
    }
  } else if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
    throw new PlatformBillingError('invalid_topup_pack_amount', 422);
  }
  if (
    input.packDollars !== undefined &&
    input.packDollars !== null &&
    input.packDollars * 100 !== input.amountCents
  ) {
    throw new PlatformBillingError('topup_amount_mismatch', 409);
  }
  if (sessionUsesV2 && (input.amountTotalCents === undefined || input.amountTotalCents === null)) {
    throw new PlatformBillingError('topup_amount_mismatch', 409);
  }
  if (
    input.amountTotalCents !== undefined &&
    input.amountTotalCents !== null &&
    input.amountTotalCents !== input.amountCents
  ) {
    throw new PlatformBillingError('topup_amount_mismatch', 409);
  }
  const applyFn = input.applyTopupFn ?? applyWorkspaceCreditTopup;
  const result = await applyFn(input.orgId, input.checkoutSessionId, input.amountCents);
  if (!result.applied) {
    return { applied: false, duplicate: true, creditsBalanceCents: result.creditsBalanceCents };
  }
  return { applied: true, duplicate: false, creditsBalanceCents: result.creditsBalanceCents };
}

async function applySubscriptionReadback(input: {
  subscription: Stripe.Subscription;
  config: PlatformBillingConfig;
  event?: Stripe.Event;
  now?: Date;
  sendPaymentFailedEmail?: (email: PlatformPaymentFailedEmail) => Promise<void>;
}): Promise<void> {
  const isV2Mode = Boolean(input.config.billingV2Enabled);

  let siteId: number;
  let orgId: string;
  let stripeCustomerId: string;
  let stripeSubscriptionId: string;
  let stripePriceId: string;
  let status: Stripe.Subscription.Status;
  let currentPeriodStart: Date;
  let currentPeriodEnd: Date;
  let trialStartedAt: Date | null;
  let trialEndsAt: Date | null;
  let cancelAtPeriodEnd: boolean;
  let livemode: boolean;
  let persistenceTier: PlatformBillingPlanTier;
  let v2PlanTier: PlatformBillingV2PlanTier | null = null;
  let v2BillingInterval: PlatformBillingInterval = 'month';
  let subscriptionAmountCents: number | null = null;

  if (isV2Mode) {
    if (
      !input.config.starterV2MonthlyPriceId ||
      !input.config.starterV2AnnualPriceId ||
      !input.config.growthV2MonthlyPriceId ||
      !input.config.growthV2AnnualPriceId ||
      !input.config.studioV2MonthlyPriceId ||
      !input.config.studioV2AnnualPriceId
    ) {
      throw new PlatformBillingError('platform_billing_unconfigured', 503);
    }
    const snapshot = snapshotPlatformV2Subscription(input.subscription, {
      starterV2MonthlyPriceId: input.config.starterV2MonthlyPriceId,
      starterV2AnnualPriceId: input.config.starterV2AnnualPriceId,
      legacyStarterV2MonthlyPriceIds: resolveLegacyStarterV2MonthlyPriceIds(input.config),
      growthV2MonthlyPriceId: input.config.growthV2MonthlyPriceId,
      growthV2AnnualPriceId: input.config.growthV2AnnualPriceId,
      studioV2MonthlyPriceId: input.config.studioV2MonthlyPriceId,
      studioV2AnnualPriceId: input.config.studioV2AnnualPriceId,
      legacyStudioV2MonthlyPriceIds: resolveLegacyStudioV2MonthlyPriceIds(input.config),
    });
    siteId = snapshot.siteId;
    orgId = snapshot.orgId;
    stripeCustomerId = snapshot.stripeCustomerId;
    stripeSubscriptionId = snapshot.stripeSubscriptionId;
    stripePriceId = snapshot.stripePriceId;
    v2BillingInterval = snapshot.billingInterval;
    subscriptionAmountCents =
      snapshot.billingInterval === 'year'
        ? Math.round(snapshot.unitAmountCents / 12)
        : snapshot.unitAmountCents > 0
          ? snapshot.unitAmountCents
          : null;
    status = snapshot.status;
    currentPeriodStart = snapshot.currentPeriodStart;
    currentPeriodEnd = snapshot.currentPeriodEnd;
    trialStartedAt = snapshot.trialStartedAt;
    trialEndsAt = snapshot.trialEndsAt;
    cancelAtPeriodEnd = snapshot.cancelAtPeriodEnd;
    livemode = snapshot.livemode;
    v2PlanTier = snapshot.planTier;
    persistenceTier = snapshot.planTier === 'starter_v2' ? 'starter' : 'pro';
  } else {
    if (!input.config.growthMonthlyPriceId) {
      throw new PlatformBillingError('platform_billing_unconfigured', 503);
    }
    const snapshot = snapshotGrowthSubscription(input.subscription, {
      growthMonthlyPriceId: input.config.growthMonthlyPriceId,
      starterMonthlyPriceId: input.config.starterMonthlyPriceId,
    });
    siteId = snapshot.siteId;
    orgId = snapshot.orgId;
    stripeCustomerId = snapshot.stripeCustomerId;
    stripeSubscriptionId = snapshot.stripeSubscriptionId;
    stripePriceId = snapshot.stripePriceId;
    const rawUnit = input.subscription.items.data[0]?.price?.unit_amount;
    subscriptionAmountCents = typeof rawUnit === 'number' && rawUnit > 0 ? rawUnit : null;
    status = snapshot.status;
    currentPeriodStart = snapshot.currentPeriodStart;
    currentPeriodEnd = snapshot.currentPeriodEnd;
    trialStartedAt = snapshot.trialStartedAt;
    trialEndsAt = snapshot.trialEndsAt;
    cancelAtPeriodEnd = snapshot.cancelAtPeriodEnd;
    livemode = snapshot.livemode;
    persistenceTier = snapshot.planTier;
  }

  if (livemode !== input.config.expectedLivemode) {
    throw new PlatformBillingContractError('billing_livemode_mismatch');
  }
  const bundledCents =
    isV2Mode && v2PlanTier && status === 'active'
      ? resolveWorkspaceV2TierMeta(v2PlanTier, orgId).bundled_tool_credits_cents
      : 0;
  const dueBundledCycles =
    bundledCents > 0
      ? dueV2BundledCreditCycles({
          billingInterval: v2BillingInterval,
          currentPeriodStart,
          currentPeriodEnd,
          now: input.now ?? new Date(),
        })
      : [];
  const firstBundledCycle = dueBundledCycles[0] ?? null;
  const persistence = await TenantDB.forOrg(orgId).persistPlatformSubscription({
    siteId,
    stripeCustomerId,
    stripeSubscriptionId,
    stripePriceId,
    subscriptionStatus: status,
    currentPeriodStart,
    currentPeriodEnd,
    trialStartedAt,
    trialEndsAt,
    cancelAtPeriodEnd,
    pastDueGraceMs: ARCOPS_PAST_DUE_GRACE_MS,
    planCode: ARCOPS_GROWTH_PLAN_CODE,
    planTier: persistenceTier,
    subscriptionAmountCents,
    ...(bundledCents > 0 && firstBundledCycle
      ? {
          bundledCreditGrant: {
            idempotencyKey: `v2_bundled:${stripeSubscriptionId}:${firstBundledCycle.toISOString()}`,
            amountCents: bundledCents,
            livemode,
          },
        }
      : {}),
    event: input.event
      ? {
          id: input.event.id,
          createdAt: dateFromUnix(input.event.created),
        }
      : undefined,
  });

  // For annual V2 subscriptions, grant each subsequent elapsed monthly Tool Credit cycle
  // idempotently on webhook readback and hourly reconciliation (including missed-run catch-up).
  if (bundledCents > 0 && dueBundledCycles.length > 1) {
    for (const cycleStart of dueBundledCycles.slice(1)) {
      await applyWorkspaceCreditTopup(
        orgId,
        `v2_bundled:${stripeSubscriptionId}:${cycleStart.toISOString()}`,
        bundledCents,
      );
    }
  }

  if (persistence?.transitionedToPastDue) {
    // Notification is best-effort: a provider outage must never fail webhook
    // processing or reconciliation. The durable billing.payment.failed event
    // remains the replay-safe record of the transition.
    try {
      const context = await TenantDB.forOrg(orgId).platformPaymentFailedNotificationContext(siteId);
      const baseUrl = process.env.BETTER_AUTH_URL || 'http://localhost:8080';
      if (context?.billingEmail) {
        const send = input.sendPaymentFailedEmail ?? sendPlatformPaymentFailedEmail;
        await send({
          email: context.billingEmail,
          siteName: context.siteName,
          manageUrl: `${baseUrl}/w/${context.workspaceSlug}/settings/billing?site=${siteId}`,
          graceEndsAt: persistence.graceUntil?.toISOString() ?? null,
          siteId,
        });
      }
    } catch (error) {
      console.error('[platform-billing] payment failed notification error:', error);
    }
  }
}

function stripeObjectId(value: string | { id: string } | null): string | null {
  if (typeof value === 'string') return value;
  return value?.id ?? null;
}

function isNonSubscriptionSiblingProductEvent(event: Stripe.Event): boolean {
  if (event.type !== 'checkout.session.completed' && event.type !== 'invoice.paid') return false;
  if (subscriptionIdFromPlatformEvent(event)) return false;

  const object = event.data.object as unknown as Record<string, unknown>;
  // Older Stripe Invoice payloads carried the subscription at the top level.
  // Never treat one of those as a one-off merely because it predates parent.
  if (object.subscription) return false;
  if (event.type === 'checkout.session.completed' && object.mode !== 'payment') return false;

  const rawMetadata = object.metadata;
  if (!rawMetadata || typeof rawMetadata !== 'object' || Array.isArray(rawMetadata)) return false;
  const metadata = rawMetadata as Record<string, unknown>;
  if (Object.keys(metadata).some((key) => key.startsWith('arcops_'))) return false;

  return ['app', 'pack', 'pack_id'].some(
    (key) => typeof metadata[key] === 'string' && (metadata[key] as string).trim().length > 0,
  );
}

/**
 * Confirms the Checkout redirect against Stripe's current records. The
 * browser-provided Session id is only a lookup key; identity, plan, customer,
 * mode, and livemode are all revalidated before entitlement is persisted.
 */
export async function confirmPlatformCheckoutSession(input: {
  orgId: string;
  siteId: number;
  checkoutSessionId: string;
  stripe?: Stripe;
  config?: PlatformBillingConfig;
}): Promise<PlatformBillingView> {
  const config = configured('checkout', input.config);
  const stripe = input.stripe ?? stripeClient(config);

  try {
    const session = await stripe.checkout.sessions.retrieve(input.checkoutSessionId);
    const metadata = session.metadata ?? {};
    if (session.mode === 'payment' && metadata.arcops_kind === 'credit_topup') {
      if (
        metadata.arcops_site_id !== String(input.siteId) ||
        metadata.arcops_org_id !== input.orgId ||
        (session.client_reference_id != null &&
          session.client_reference_id !== String(input.siteId))
      ) {
        throw new PlatformBillingContractError('billing_topup_org_mismatch');
      }
      const amountCents = Number(metadata.arcops_amount_cents);
      const packDollars =
        metadata.arcops_topup_pack_dollars !== undefined
          ? Number(metadata.arcops_topup_pack_dollars)
          : undefined;
      await applyVerifiedToolCreditTopup({
        orgId: metadata.arcops_org_id,
        expectedOrgId: input.orgId,
        checkoutSessionId: session.id,
        amountCents,
        amountTotalCents: session.amount_total,
        packDollars,
        currency: session.currency,
        billingVersion: metadata.arcops_billing_version ?? 'v1',
        paymentStatus: session.payment_status,
        sessionStatus: session.status,
        livemode: session.livemode,
        config,
      });
      return readPlatformBillingView(input.orgId, input.siteId);
    }

    const sessionCustomerId = stripeObjectId(session.customer);
    const subscriptionId = stripeObjectId(session.subscription);
    const validPlanCode = config.billingV2Enabled
      ? metadata.arcops_plan_code === ARCOPS_V2_PLAN_CODE ||
        metadata.arcops_plan_code === ARCOPS_GROWTH_PLAN_CODE
      : metadata.arcops_plan_code === ARCOPS_GROWTH_PLAN_CODE;
    if (
      session.livemode !== config.expectedLivemode ||
      session.status !== 'complete' ||
      session.mode !== 'subscription' ||
      session.client_reference_id !== String(input.siteId) ||
      metadata.arcops_site_id !== String(input.siteId) ||
      metadata.arcops_org_id !== input.orgId ||
      !validPlanCode ||
      !sessionCustomerId ||
      !subscriptionId
    ) {
      throw new PlatformBillingContractError('billing_checkout_confirmation_invalid');
    }

    const billingContext = await TenantDB.forOrg(input.orgId).platformBillingPortalContext(
      input.siteId,
    );
    if (!billingContext || billingContext.customerId !== sessionCustomerId) {
      throw new PlatformBillingContractError('billing_subscription_customer_mismatch');
    }

    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    await applySubscriptionReadback({ subscription, config });
    return readPlatformBillingView(input.orgId, input.siteId);
  } catch (error) {
    if (error instanceof PlatformBillingContractError) {
      throw new PlatformBillingError(error.code, 409);
    }
    const mapped = persistenceError(error);
    if (mapped) throw mapped;
    if (error instanceof PlatformBillingError) throw error;
    throw new PlatformBillingError('platform_billing_provider_unavailable', 503, true);
  }
}

export async function processPlatformBillingEvent(input: {
  event: Stripe.Event;
  payload: unknown;
  stripe?: Stripe;
  config?: PlatformBillingConfig;
  sendPaymentFailedEmail?: (email: PlatformPaymentFailedEmail) => Promise<void>;
}): Promise<PlatformWebhookResult> {
  const config = configured('webhook', input.config);
  const reservation = await TenantDB.reservePlatformBillingEvent({
    stripeEventId: input.event.id,
    eventType: input.event.type,
    eventCreatedAt: dateFromUnix(input.event.created),
    livemode: input.event.livemode,
    payload: input.payload,
  });
  if (reservation.duplicate) {
    if (reservation.status === 'processing') {
      throw new PlatformBillingError('platform_billing_event_in_progress', 503, true);
    }
    return { status: reservation.status as 'processed' | 'ignored' | 'rejected', duplicate: true };
  }

  if (!PLATFORM_BILLING_EVENT_TYPES.has(input.event.type)) {
    await finalizeEvent(input.event.id, { status: 'ignored', errorCode: 'event_type_ignored' });
    return { status: 'ignored', duplicate: false };
  }
  if (input.event.livemode !== config.expectedLivemode) {
    // Deterministic contract failure: retrying this event can never succeed,
    // so park it in the terminal 'rejected' state (never reclaimed) and let
    // Stripe's follow-up retries resolve as cheap duplicates.
    await finalizeEvent(input.event.id, {
      status: 'rejected',
      errorCode: 'billing_livemode_mismatch',
    });
    throw new PlatformBillingError('billing_livemode_mismatch', 400);
  }

  if (input.event.type === 'checkout.session.completed') {
    const rawSession = input.event.data.object as Stripe.Checkout.Session;
    const sessionMeta = rawSession.metadata ?? {};
    if (rawSession.mode === 'payment' && sessionMeta.arcops_kind === 'credit_topup') {
      const orgId = typeof sessionMeta.arcops_org_id === 'string' ? sessionMeta.arcops_org_id : '';
      const siteId = Number(sessionMeta.arcops_site_id);
      const amountCents = Number(sessionMeta.arcops_amount_cents);
      const packDollars =
        sessionMeta.arcops_topup_pack_dollars !== undefined
          ? Number(sessionMeta.arcops_topup_pack_dollars)
          : undefined;
      let tenantVerified = false;
      try {
        if (!orgId || !Number.isInteger(siteId) || siteId <= 0) {
          throw new PlatformBillingError('billing_topup_identity_invalid', 409);
        }
        if (
          rawSession.client_reference_id != null &&
          rawSession.client_reference_id !== String(siteId)
        ) {
          throw new PlatformBillingError('billing_topup_org_mismatch', 409);
        }
        try {
          await TenantDB.forOrg(orgId).assertSiteInOrg(siteId);
          tenantVerified = true;
        } catch (tenantErr) {
          if (
            tenantErr instanceof TenantError &&
            (tenantErr.code === 'not_found' ||
              tenantErr.code === 'site_not_found' ||
              tenantErr.httpStatus === 404 ||
              tenantErr.httpStatus === 403)
          ) {
            throw new PlatformBillingError('billing_topup_org_mismatch', 409);
          }
          throw tenantErr;
        }
        await applyVerifiedToolCreditTopup({
          orgId,
          expectedOrgId: orgId,
          checkoutSessionId: rawSession.id,
          amountCents,
          amountTotalCents: rawSession.amount_total,
          packDollars,
          currency: rawSession.currency,
          billingVersion: sessionMeta.arcops_billing_version ?? 'v1',
          paymentStatus: rawSession.payment_status,
          sessionStatus: rawSession.status,
          livemode: rawSession.livemode,
          config,
        });
      } catch (err) {
        const deterministic =
          err instanceof PlatformBillingContractError ||
          (err instanceof PlatformBillingError &&
            !err.retryable &&
            err.httpStatus >= 400 &&
            err.httpStatus < 500) ||
          (err instanceof TenantError && err.code.startsWith('billing_'));
        await finalizeEvent(input.event.id, {
          status: deterministic ? 'rejected' : 'failed',
          orgId: tenantVerified ? orgId : undefined,
          siteId: tenantVerified ? siteId : undefined,
          errorCode: errorCode(err),
        });
        if (deterministic) throw err;
        const mapped = persistenceError(err);
        if (mapped) throw mapped;
        if (err instanceof PlatformBillingError) throw err;
        throw new PlatformBillingError('platform_billing_storage_unavailable', 503, true);
      }
      await finalizeEvent(input.event.id, {
        status: 'processed',
        orgId,
        siteId,
      });
      return { status: 'processed', duplicate: false };
    }
  }

  const subscriptionId = subscriptionIdFromPlatformEvent(input.event);
  if (!subscriptionId) {
    if (isNonSubscriptionSiblingProductEvent(input.event)) {
      await finalizeEvent(input.event.id, {
        status: 'ignored',
        errorCode: 'non_subscription_event',
      });
      return {
        status: 'ignored',
        duplicate: false,
        ignored: true,
        reason: 'non_subscription_event',
      };
    }
    await finalizeEvent(input.event.id, {
      status: 'rejected',
      errorCode: 'billing_subscription_id_missing',
    });
    throw new PlatformBillingError('billing_subscription_id_missing', 400);
  }

  try {
    const stripe = input.stripe ?? stripeClient(config);
    // Event payload order is not authoritative. Re-reading the current
    // Subscription makes duplicate and out-of-order deliveries converge.
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    await applySubscriptionReadback({
      subscription,
      config,
      event: input.event,
      sendPaymentFailedEmail: input.sendPaymentFailedEmail,
    });
    return { status: 'processed', duplicate: false };
  } catch (error) {
    // Deterministic failures (contract violations, cross-tenant identity
    // mismatches) can never succeed on retry: park them in the terminal
    // 'rejected' state instead of the reclaimable 'failed' state.
    const deterministic =
      error instanceof PlatformBillingContractError ||
      (error instanceof TenantError && error.code.startsWith('billing_'));
    await finalizeEvent(input.event.id, {
      status: deterministic ? 'rejected' : 'failed',
      stripeSubscriptionId: subscriptionId,
      errorCode: errorCode(error),
    });
    if (error instanceof PlatformBillingContractError) {
      throw new PlatformBillingError(error.code, 409);
    }
    const mapped = persistenceError(error);
    if (mapped) throw mapped;
    if (error instanceof PlatformBillingError) throw error;
    throw new PlatformBillingError('platform_billing_provider_unavailable', 503, true);
  }
}

export async function reconcilePlatformSubscriptions(
  input: {
    limit?: number;
    now?: Date;
    stripe?: Stripe;
    config?: PlatformBillingConfig;
    sendPaymentFailedEmail?: (email: PlatformPaymentFailedEmail) => Promise<void>;
  } = {},
): Promise<{ checked: number; failed: number }> {
  const config = configured('reconcile', input.config);
  const stripe = input.stripe ?? stripeClient(config);
  const subscriptionIds = await TenantDB.listPlatformSubscriptionIds(input.limit ?? 500);
  const seen = new Set<string>();
  let checked = 0;
  let failed = 0;
  for (const subscriptionId of subscriptionIds) {
    seen.add(subscriptionId);
    checked += 1;
    try {
      const subscription = await stripe.subscriptions.retrieve(subscriptionId);
      await applySubscriptionReadback({
        subscription,
        config,
        now: input.now,
        sendPaymentFailedEmail: input.sendPaymentFailedEmail,
      });
    } catch {
      failed += 1;
    }
  }

  // Annual V2 subscriptions receive no monthly Stripe invoice webhook, so paginate
  // every active subscription on the 3 V2 annual Price IDs directly from Stripe
  // to guarantee complete monthly bundled Tool Credit delivery even beyond the DB batch cap.
  if (config.billingV2Enabled && typeof stripe.subscriptions?.list === 'function') {
    const annualPriceIds = [
      config.starterV2AnnualPriceId,
      config.growthV2AnnualPriceId,
      config.studioV2AnnualPriceId,
    ].filter((id): id is string => Boolean(id));
    const maxPagesPerPrice = 100;
    for (const priceId of annualPriceIds) {
      let startingAfter: string | undefined;
      for (let page = 0; page < maxPagesPerPrice; page += 1) {
        let listRes: Stripe.ApiList<Stripe.Subscription>;
        try {
          listRes = await stripe.subscriptions.list({
            status: 'active',
            price: priceId,
            limit: 100,
            ...(startingAfter ? { starting_after: startingAfter } : {}),
          });
        } catch {
          failed += 1;
          break;
        }
        const items = Array.isArray(listRes.data) ? listRes.data : [];
        for (const sub of items) {
          if (!sub?.id || seen.has(sub.id)) continue;
          if (!sub.metadata?.arcops_org_id || !sub.metadata?.arcops_site_id) continue;
          seen.add(sub.id);
          checked += 1;
          try {
            await applySubscriptionReadback({
              subscription: sub,
              config,
              now: input.now,
              sendPaymentFailedEmail: input.sendPaymentFailedEmail,
            });
          } catch {
            failed += 1;
          }
        }
        const lastId = items[items.length - 1]?.id;
        if (!listRes.has_more || !lastId) break;
        startingAfter = lastId;
      }
    }
  }

  return { checked, failed };
}

/**
 * V1 §7: the free trial covers the first three shipped deliverables (up to 30
 * days). Called when a release receipt becomes verified: once the Site has
 * that many verified receipts created inside its trial window, the Stripe
 * trial ends now and the resulting subscription webhook moves the entitlement
 * to active through the existing reconcile path (never written here). Billing
 * must never hold a verified release hostage, so every failure is logged and
 * swallowed.
 *
 * The receipt window has no upper bound on purpose: receipt timestamps come
 * from the database server while `now` comes from the app process, and any
 * clock skew between them must not drop a legitimately shipped deliverable.
 */
export async function endTrialAfterFreeDeliverables(input: {
  siteId: number;
  now?: Date;
  stripe?: Stripe;
  config?: PlatformBillingConfig;
  readState?: (
    siteId: number,
  ) => Promise<Awaited<ReturnType<typeof TenantDB.platformTrialEndReadState>>>;
}): Promise<void> {
  try {
    const config = input.config ?? readPlatformBillingConfig();
    if (!config.secretKey) return;
    const readState =
      input.readState ?? ((siteId: number) => TenantDB.platformTrialEndReadState(siteId));
    const state = await readState(input.siteId);
    if (!state || state.subscriptionStatus !== 'trialing') return;
    if (!state.stripeSubscriptionId || !state.trialStartedAt) return;
    const trialStartedAt = state.trialStartedAt;
    const shippedFree = state.verifiedReceiptCreatedAts.filter(
      (createdAt) => createdAt >= trialStartedAt,
    ).length;
    if (shippedFree < ARCOPS_GROWTH_TRIAL_FREE_DELIVERABLES) return;
    const stripe = input.stripe ?? stripeClient({ ...config, secretKey: config.secretKey });
    await stripe.subscriptions.update(
      state.stripeSubscriptionId,
      { trial_end: 'now' },
      { idempotencyKey: `arcops-trial-end:${input.siteId}:${state.stripeSubscriptionId}` },
    );
  } catch (error) {
    console.error('[platform-billing] trial early-end failed:', error);
  }
}

export async function maybeTriggerWorkspaceAutoTopup(input: {
  orgId: string;
  usage: WorkspaceUsageSnapshot;
  stripe?: Stripe;
  config?: PlatformBillingConfig;
}): Promise<{ reloaded: boolean; creditsBalanceCents: number }> {
  const { orgId, usage } = input;
  if (
    usage.plan_tier === 'free_trial' ||
    !usage.auto_top_up.enabled ||
    usage.credits_remaining_cents >= usage.auto_top_up.threshold_cents
  ) {
    return { reloaded: false, creditsBalanceCents: usage.credits_remaining_cents };
  }
  const config = input.config ?? readPlatformBillingConfig();
  if (!config.secretKey || !config.checkoutEnabled) {
    return { reloaded: false, creditsBalanceCents: usage.credits_remaining_cents };
  }
  const portalCtx = await TenantDB.forOrg(orgId)
    .platformBillingPortalContext(0)
    .catch(() => null);
  if (!portalCtx?.customerId) {
    return { reloaded: false, creditsBalanceCents: usage.credits_remaining_cents };
  }

  const stripe = input.stripe ?? stripeClient({ ...config, secretKey: config.secretKey });
  try {
    const methods = await stripe.paymentMethods.list({
      customer: portalCtx.customerId,
      type: 'card',
      limit: 1,
    });
    const pm = methods.data[0];
    if (!pm?.id) {
      return { reloaded: false, creditsBalanceCents: usage.credits_remaining_cents };
    }
    const amountCents = Math.max(500, Math.round(usage.auto_top_up.amount_cents));
    const dayBucket = new Date().toISOString().slice(0, 13);
    const pi = await stripe.paymentIntents.create(
      {
        amount: amountCents,
        currency: 'usd',
        customer: portalCtx.customerId,
        payment_method: pm.id,
        off_session: true,
        confirm: true,
        metadata: {
          arcops_kind: 'auto_credit_topup',
          arcops_org_id: orgId,
          arcops_amount_cents: String(amountCents),
        },
      },
      {
        idempotencyKey: `arcops-auto-topup:${orgId}:${dayBucket}:${usage.credits_remaining_cents}`,
      },
    );
    if (pi.status === 'succeeded') {
      const applied = await applyWorkspaceCreditTopup(orgId, pi.id, amountCents);
      return { reloaded: applied.applied, creditsBalanceCents: applied.creditsBalanceCents };
    }
  } catch {
    // Off-session card declined or requires 3DS; disable autoTopUp to avoid retry loops
    await disableWorkspaceAutoTopupServerSide(orgId).catch(() => {});
  }
  return { reloaded: false, creditsBalanceCents: usage.credits_remaining_cents };
}

export type WorkspaceCapability =
  | 'add_product'
  | 'schedule_routine'
  | 'mika_execution'
  | 'github_pr_publish'
  | 'x_api_publish'
  | 'outbound_email_send'
  | 'dataforseo_research'
  | 'image_generation'
  | 'custom_email_domain';

export type WorkspaceCapabilityDecision =
  | {
      allowed: true;
      usage: WorkspaceUsageSnapshot;
      nonToolWeeklySpentUsd?: number;
      enforcementEnabled?: boolean;
    }
  | {
      allowed: false;
      httpStatus: 402;
      code:
        | 'product_limit_reached'
        | 'routine_upgrade_required'
        | 'quota_exhausted'
        | 'upgrade_required';
      message: string;
      usage: WorkspaceUsageSnapshot;
    };

export async function assertWorkspaceCapability(
  orgId: string,
  capability: WorkspaceCapability,
  opts?: {
    config?: PlatformBillingConfig;
    stripe?: Stripe;
    resolveOrgV2PriceFn?: typeof resolveOrgActiveV2Price;
  },
): Promise<WorkspaceCapabilityDecision> {
  const config = opts?.config ?? readPlatformBillingConfig();
  if (!config.enforcementEnabled) {
    return {
      allowed: true,
      enforcementEnabled: false,
      usage: {
        plan_tier: 'pro',
        plan_name: 'Ultra',
        plan_price_monthly_cents: 9900,
        product_limit: 5,
        products_used: 0,
        weekly_used_percent: 0,
        weekly_spent_usd: 0,
        weekly_limit_usd: 30,
        resets_in_days: 7,
        resets_at: new Date().toISOString(),
        credits_remaining_cents: 0,
        monthly_additional_usage_cents: 0,
        monthly_additional_limit_cents: null,
        auto_top_up: { enabled: false, threshold_cents: 500, amount_cents: 2000 },
      },
    };
  }
  const now = new Date();
  const { usage: rawUsage, nonToolWeeklySpentUsd } = await readWorkspaceUsageAndSettings(
    orgId,
    now,
  );
  let usage = rawUsage;
  if (config.billingV2Enabled) {
    // Fail closed if entitlement lookup errors — never fall back to legacy Ultra -> Studio (30 products).
    const resolveFn = opts?.resolveOrgV2PriceFn ?? resolveOrgActiveV2Price;
    const orgV2Price = await resolveFn(orgId, config, now, { swallowErrors: false });
    const isComplimentary =
      Boolean(rawUsage.is_complimentary) ||
      parseComplimentaryOrgIds(process.env.ARCOPS_COMPLIMENTARY_ORG_IDS).has(orgId);
    const v2 = buildPlatformBillingV2View({
      config,
      orgId,
      accessState: orgV2Price ? 'active' : isComplimentary ? 'active' : 'required',
      stripePriceId: orgV2Price?.stripePriceId ?? null,
      usagePlanTier: rawUsage.plan_tier,
      usagePlanName: rawUsage.plan_name,
      allowUsageFallback: isComplimentary,
    });
    if (v2) {
      usage = normalizeV2WorkspaceUsage({
        usage: rawUsage,
        v2,
        legacyGrandfathered: Boolean(orgV2Price?.legacyGrandfathered),
      });
    }
  }

  if (capability === 'add_product') {
    if (usage.products_used >= usage.product_limit) {
      return {
        allowed: false,
        httpStatus: 402,
        code: 'product_limit_reached',
        message: config.billingV2Enabled
          ? `Your ${usage.plan_name} plan includes up to ${usage.product_limit} active ${usage.product_limit === 1 ? 'product' : 'products'}.`
          : usage.plan_tier === 'pro'
            ? `Your Ultra plan includes up to ${usage.product_limit} active products.`
            : usage.product_limit > 1
              ? `Your current workspace limit includes up to ${usage.product_limit} active products.`
              : 'Your current plan includes 1 active product. Upgrade to Ultra ($99/mo) to operate up to 5 products in one workspace.',
        usage,
      };
    }
    return { allowed: true, usage };
  }

  if (capability === 'schedule_routine') {
    if (usage.plan_tier === 'free_trial') {
      return {
        allowed: false,
        httpStatus: 402,
        code: 'routine_upgrade_required',
        message:
          'Custom scheduled Routines require Pro ($39/mo, up to 3 Routines) or Ultra ($99/mo, unlimited Routines).',
        usage,
      };
    }
    return { allowed: true, usage };
  }

  if (capability === 'github_pr_publish') {
    if (usage.plan_tier === 'free_trial') {
      return {
        allowed: false,
        httpStatus: 402,
        code: 'upgrade_required',
        message:
          'Automated GitHub pull requests require Pro ($39/mo) or Ultra ($99/mo). On the Free plan, you can review and copy Mika’s Markdown draft directly from Tasks.',
        usage,
      };
    }
    return { allowed: true, usage };
  }

  if (capability === 'x_api_publish') {
    if (usage.plan_tier === 'free_trial') {
      return {
        allowed: false,
        httpStatus: 402,
        code: 'upgrade_required',
        message:
          '1-click X API publishing requires Pro ($39/mo) or Ultra ($99/mo). On the Free plan, click "Open in X" to publish your draft manually.',
        usage,
      };
    }
    return { allowed: true, usage };
  }

  if (capability === 'outbound_email_send') {
    if (usage.plan_tier === 'free_trial') {
      return {
        allowed: false,
        httpStatus: 402,
        code: 'upgrade_required',
        message: 'Sending live outbound customer replies requires Pro ($39/mo) or Ultra ($99/mo).',
        usage,
      };
    }
    return { allowed: true, usage };
  }

  if (capability === 'custom_email_domain') {
    if (usage.plan_tier === 'free_trial') {
      return {
        allowed: false,
        httpStatus: 402,
        code: 'upgrade_required',
        message:
          'Connecting a custom domain mailbox (support@yourdomain.com) requires Pro ($39/mo) or Ultra ($99/mo). Your built-in @arcops.cc mailbox remains active on Free.',
        usage,
      };
    }
    return { allowed: true, usage };
  }

  if (capability === 'dataforseo_research') {
    if (usage.plan_tier === 'free_trial') {
      return {
        allowed: false,
        httpStatus: 402,
        code: 'upgrade_required',
        message:
          'Live DataForSEO keyword demand and SERP research requires Pro ($39/mo) or Ultra ($99/mo).',
        usage,
      };
    }
  }

  if (capability === 'image_generation') {
    if (usage.plan_tier === 'free_trial') {
      return {
        allowed: false,
        httpStatus: 402,
        code: 'upgrade_required',
        message:
          'AI visual asset generation (GPT Image 2.5) requires Pro ($39/mo) or Ultra ($99/mo).',
        usage,
      };
    }
  }

  // capability === 'mika_execution' | 'dataforseo_research' | 'image_generation'
  let availableCreditsCents = usage.credits_remaining_cents;
  if (
    usage.plan_tier !== 'free_trial' &&
    usage.auto_top_up.enabled &&
    availableCreditsCents < usage.auto_top_up.threshold_cents
  ) {
    const reload = await maybeTriggerWorkspaceAutoTopup({
      orgId,
      usage,
      stripe: opts?.stripe,
      config,
    });
    availableCreditsCents = reload.creditsBalanceCents;
  }

  if (usage.weekly_used_percent < 100) {
    return { allowed: true, usage, nonToolWeeklySpentUsd, enforcementEnabled: true };
  }

  const withinMonthlyAdditionalLimit =
    usage.monthly_additional_limit_cents === null ||
    usage.monthly_additional_usage_cents < usage.monthly_additional_limit_cents;

  if (
    usage.plan_tier !== 'free_trial' &&
    availableCreditsCents > 0 &&
    withinMonthlyAdditionalLimit
  ) {
    return {
      allowed: true,
      usage: { ...usage, credits_remaining_cents: availableCreditsCents },
      nonToolWeeklySpentUsd,
      enforcementEnabled: true,
    };
  }

  return {
    allowed: false,
    httpStatus: 402,
    code: 'quota_exhausted',
    message:
      usage.plan_tier === 'free_trial'
        ? 'You have used 100% of your Free weekly allowance. Upgrade to Pro ($39/mo) or Ultra ($99/mo) to continue running Mika.'
        : 'You have reached 100% of your weekly usage allowance. Top up additional credits or upgrade your plan in Settings -> Usage & Billing.',
    usage,
  };
}
