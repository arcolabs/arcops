// src/lib/features/gate.ts
//
// The single resolver every gated surface asks "is this feature live for this
// workspace?". Evaluation order is fixed:
//
//   1. global kill-switch (env)      -- off => dark for everyone, instant rollback
//   2. dev bypass (non-production)   -- authenticated actors see everything
//   3. self-hosted default-on        -- ARCOPS_SELF_HOSTED=1 unlocks core features without grants
//   4. cloud production default-on   -- PRODUCTION_DEFAULT_ON unlocks core features (unless FEATURES_REQUIRE_GRANT=1)
//   5. workspace grant row           -- allowlist fallback for pilot/gated features
//
// No caching by design: the grant lookup is an indexed point read on a tiny
// table, and a TTL cache would make grant/revoke lag visible to operators
// during exactly the rollout window where they are watching it. Revisit only
// if this query ever shows up in a slow-query profile.
//
// Callers:
//   - auth wrappers (requireFeature) -> API deny
//   - /api/auth/workspace            -> UI nav flag
//   - inbox route loader             -> page deny

import { workspaceFeatureGrantActive } from '@/lib/db/tenant';
import {
  devBypassEnabled,
  featureKillSwitchOn,
  FEATURE_KEYS,
  productionFeatureDefaultEnabled,
  selfHostedFeatureDefaultEnabled,
  type FeatureKey,
} from './contracts';

export async function featureEnabledForOrg(
  feature: FeatureKey,
  orgId: string | null | undefined,
): Promise<boolean> {
  if (!featureKillSwitchOn(feature)) return false;
  if (devBypassEnabled()) return true;
  if (!orgId) return false;
  if (selfHostedFeatureDefaultEnabled(feature)) return true;
  if (productionFeatureDefaultEnabled(feature)) return true;
  return workspaceFeatureGrantActive(orgId, feature);
}

// Resolve all registered features for an org in one pass -- used by the
// workspace endpoint so the UI gets a flags map instead of N round-trips.
export async function featureFlagsForOrg(
  orgId: string | null | undefined,
): Promise<Record<FeatureKey, boolean>> {
  const flags = {} as Record<FeatureKey, boolean>;
  for (const key of FEATURE_KEYS) {
    flags[key] = await featureEnabledForOrg(key, orgId);
  }
  return flags;
}
