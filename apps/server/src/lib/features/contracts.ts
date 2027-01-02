// src/lib/features/contracts.ts
//
// Feature-key registry and deployment-level switches for workspace-gated
// features. Single source of truth for "which features exist and what env
// controls them". The grant table (db/schema/workspace-feature-grants.ts)
// stores org-level entitlements; this file owns the keys and the global
// kill-switch semantics. The two must change together only via this module.

export const CANONICAL_UNIFIED_INBOX_FEATURE = 'unified_inbox' as const;
export const LEGACY_INBOX_EMPLOYEE_FEATURE = 'inbox_employee' as const;

export const FEATURE_KEYS = [
  CANONICAL_UNIFIED_INBOX_FEATURE,
  LEGACY_INBOX_EMPLOYEE_FEATURE,
] as const;
export type FeatureKey = (typeof FEATURE_KEYS)[number];

export function isFeatureKey(value: unknown): value is FeatureKey {
  return typeof value === 'string' && (FEATURE_KEYS as readonly string[]).includes(value);
}

export function canonicalFeatureKey(feature: FeatureKey): FeatureKey {
  switch (feature) {
    case 'unified_inbox':
    case 'inbox_employee':
      return 'unified_inbox';
  }
}

export function featureGrantKeys(feature: FeatureKey): readonly FeatureKey[] {
  switch (feature) {
    case 'unified_inbox':
      return ['unified_inbox', 'inbox_employee'];
    case 'inbox_employee':
      return ['inbox_employee', 'unified_inbox'];
  }
}

function envEnabled(name: string): boolean {
  return process.env[name] === '1';
}

function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

export function isSelfHosted(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.ARCOPS_SELF_HOSTED?.trim().toLowerCase();
  return raw === '1' || raw === 'true';
}

// Per-feature global kill-switch. Off -> the feature is dark for EVERYONE
// (no nav, no API, 404), regardless of grants. This is the instant rollback
// lever: flipping the env back to unset and redeploying/restarting removes
// the surface without touching any grant row.
//
// Deployment default for a feature when its kill-switch env is unset.
//   - unified_inbox / inbox_employee: ON across cloud production, self-hosted
//     (ARCOPS_SELF_HOSTED=1), and non-production environments. Set
//     UNIFIED_INBOX_ENABLED=0 for instant global rollback, or
//     FEATURES_REQUIRE_GRANT=1 to fall back to workspace_feature_grants allowlists.
const PRODUCTION_DEFAULT_ON: Partial<Record<FeatureKey, boolean>> = {
  unified_inbox: true,
  inbox_employee: true,
};
const SELF_HOSTED_DEFAULT_ON: Partial<Record<FeatureKey, boolean>> = {
  unified_inbox: true,
  inbox_employee: true,
};
const DEVELOPMENT_DEFAULT_ON: Partial<Record<FeatureKey, boolean>> = {
  unified_inbox: true,
  inbox_employee: true,
};

function killSwitchFallbackEnvNames(feature: FeatureKey): readonly string[] {
  switch (feature) {
    case 'unified_inbox':
      return ['UNIFIED_INBOX_ENABLED', 'INBOX_EMPLOYEE_ENABLED'];
    case 'inbox_employee':
      return ['INBOX_EMPLOYEE_ENABLED', 'UNIFIED_INBOX_ENABLED'];
  }
}

export function featureKillSwitchOn(feature: FeatureKey): boolean {
  for (const envName of killSwitchFallbackEnvNames(feature)) {
    if (envName in process.env) {
      return envEnabled(envName);
    }
  }
  if (isSelfHosted()) {
    return SELF_HOSTED_DEFAULT_ON[feature] === true;
  }
  return isProduction()
    ? PRODUCTION_DEFAULT_ON[feature] === true
    : DEVELOPMENT_DEFAULT_ON[feature] === true;
}

// Dev-only bypass: in NON-production, authenticated sessions see every
// kill-switch-on feature without a grant row, so Kai's local account works in
// every workspace. Production ignores this entirely; grants are the only
// source of enablement there (except self-hosted deployments below). Set the
// env explicitly to '0' to test the gated path locally.
export function devBypassEnabled(): boolean {
  if (isProduction()) return false;
  const value = process.env.FEATURES_DEV_BYPASS;
  if (value === '1') return true;
  if (value === '0') return false;
  return true; // default: bypass active outside production
}

// Self-hosted default-on: when ARCOPS_SELF_HOSTED=1 (even under
// NODE_ENV=production), core self-hosted features are enabled for any bound
// workspace without requiring workspace_feature_grants rows.
export function selfHostedFeatureDefaultEnabled(feature: FeatureKey): boolean {
  if (!isSelfHosted()) return false;
  return SELF_HOSTED_DEFAULT_ON[canonicalFeatureKey(feature)] === true;
}

// Cloud production default-on: enables core features for every workspace in
// NODE_ENV=production without requiring workspace_feature_grants rows, unless
// FEATURES_REQUIRE_GRANT=1 is set to enforce per-workspace allowlist grants.
export function productionFeatureDefaultEnabled(feature: FeatureKey): boolean {
  if (!isProduction()) return false;
  if (process.env.FEATURES_REQUIRE_GRANT === '1') return false;
  return PRODUCTION_DEFAULT_ON[canonicalFeatureKey(feature)] === true;
}

export function killSwitchEnvName(feature: FeatureKey): string {
  switch (feature) {
    case 'unified_inbox':
      return 'UNIFIED_INBOX_ENABLED';
    case 'inbox_employee':
      return 'INBOX_EMPLOYEE_ENABLED';
  }
}
