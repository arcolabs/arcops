import { z } from 'zod';

function stringEnum<const T extends readonly [string, ...string[]]>(values: T) {
  return z.enum(values);
}

export const INTEGRATION_GRANT_STATUSES = [
  'not_connected',
  'pending_oauth',
  'active',
  'reconnect_required',
  'error',
  'disconnecting',
  'revocation_failed',
  'disconnected',
] as const;

export const INTEGRATION_BINDING_STATUSES = [
  'unconfigured',
  'draft',
  'provisioning',
  'pending',
  'active',
  'error',
  'disabled',
] as const;

export const INTEGRATION_ROUTE_SOURCES = [
  'managed',
  'compatibility',
  'legacy_observed',
  'legacy_fallback',
  'none',
] as const;

export const INTEGRATION_ROUTE_STATUSES = [
  'active',
  'observed',
  'attention',
  'unconfigured',
] as const;

export const INTEGRATION_HEALTH_STATUSES = ['ok', 'fail', 'unknown'] as const;
export const INTEGRATION_FRESHNESS_STATUSES = ['fresh', 'stale', 'missing', 'unknown'] as const;
export const INTEGRATION_COVERAGE_STATUSES = [
  'full',
  'partial',
  'truncated',
  'backfill_pending',
  'unknown',
] as const;
export const INTEGRATION_DOCTOR_STATUSES = ['pass', 'warn', 'fail'] as const;
export const INTEGRATION_DOCTOR_AGGREGATES = ['blocked', 'needs_attention', 'ready'] as const;
export const INTEGRATION_REMEDIATION_LEVELS = [
  'auto',
  'confirm',
  'provider_console',
  'admin',
] as const;

export const integrationGrantStatusSchema = stringEnum(INTEGRATION_GRANT_STATUSES);
export const integrationBindingStatusSchema = stringEnum(INTEGRATION_BINDING_STATUSES);
export const integrationRouteSourceSchema = stringEnum(INTEGRATION_ROUTE_SOURCES);
export const integrationRouteStatusSchema = stringEnum(INTEGRATION_ROUTE_STATUSES);
export const integrationHealthStatusSchema = stringEnum(INTEGRATION_HEALTH_STATUSES);
export const integrationFreshnessStatusSchema = stringEnum(INTEGRATION_FRESHNESS_STATUSES);
export const integrationCoverageStatusSchema = stringEnum(INTEGRATION_COVERAGE_STATUSES);
export const integrationDoctorStatusSchema = stringEnum(INTEGRATION_DOCTOR_STATUSES);
export const integrationDoctorAggregateSchema = stringEnum(INTEGRATION_DOCTOR_AGGREGATES);
export const integrationRemediationLevelSchema = stringEnum(INTEGRATION_REMEDIATION_LEVELS);

export type IntegrationGrantStatus = z.infer<typeof integrationGrantStatusSchema>;
export type IntegrationBindingStatus = z.infer<typeof integrationBindingStatusSchema>;
export type IntegrationRouteSource = z.infer<typeof integrationRouteSourceSchema>;
export type IntegrationRouteStatus = z.infer<typeof integrationRouteStatusSchema>;
export type IntegrationHealthStatus = z.infer<typeof integrationHealthStatusSchema>;
export type IntegrationFreshnessStatus = z.infer<typeof integrationFreshnessStatusSchema>;
export type IntegrationCoverageStatus = z.infer<typeof integrationCoverageStatusSchema>;
export type IntegrationDoctorStatus = z.infer<typeof integrationDoctorStatusSchema>;
export type IntegrationDoctorAggregate = z.infer<typeof integrationDoctorAggregateSchema>;
export type IntegrationRemediationLevel = z.infer<typeof integrationRemediationLevelSchema>;

export const INTEGRATION_ERROR_CODES = [
  'bing_integration_disabled',
  'bing_quota_exceeded',
  'binding_plan_stale',
  'credential_invalid',
  'grant_binding_mismatch',
  'grant_reconnect_required',
  'grant_selection_required',
  'integration_admin_required',
  'indexnow_disabled',
  'indexnow_host_mismatch',
  'indexnow_key_invalid',
  'legacy_adoption_requires_human',
  'oauth_client_not_configured',
  'oauth_state_invalid',
  'provider_binding_retired',
  'provider_console_required',
  'provider_not_supported',
  'provider_request_failed',
  'site_binding_invalid',
  'stripe_account_unavailable',
  'yandex_integration_disabled',
  'yandex_quota_exceeded',
] as const;

export const integrationErrorCodeSchema = stringEnum(INTEGRATION_ERROR_CODES);
export type IntegrationErrorCode = z.infer<typeof integrationErrorCodeSchema>;

export const INTEGRATION_ENUM_REGISTRY = Object.freeze({
  grant_status: INTEGRATION_GRANT_STATUSES,
  binding_status: INTEGRATION_BINDING_STATUSES,
  route_source: INTEGRATION_ROUTE_SOURCES,
  route_status: INTEGRATION_ROUTE_STATUSES,
  health: INTEGRATION_HEALTH_STATUSES,
  provider_freshness: INTEGRATION_FRESHNESS_STATUSES,
  sync_freshness: INTEGRATION_FRESHNESS_STATUSES,
  coverage: INTEGRATION_COVERAGE_STATUSES,
  doctor_status: INTEGRATION_DOCTOR_STATUSES,
  doctor_aggregate: INTEGRATION_DOCTOR_AGGREGATES,
  remediation_level: INTEGRATION_REMEDIATION_LEVELS,
  error_code: INTEGRATION_ERROR_CODES,
});
