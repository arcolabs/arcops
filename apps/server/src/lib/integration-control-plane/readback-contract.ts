import { z } from 'zod';

import {
  INTEGRATION_BINDING_STATUSES,
  INTEGRATION_DOCTOR_AGGREGATES,
  INTEGRATION_DOCTOR_STATUSES,
  INTEGRATION_FRESHNESS_STATUSES,
  INTEGRATION_GRANT_STATUSES,
  INTEGRATION_HEALTH_STATUSES,
  INTEGRATION_ROUTE_SOURCES,
  INTEGRATION_ROUTE_STATUSES,
  type IntegrationBindingStatus,
  type IntegrationCoverageStatus,
  type IntegrationDoctorAggregate,
  type IntegrationDoctorStatus,
  type IntegrationFreshnessStatus,
  type IntegrationGrantStatus,
  type IntegrationHealthStatus,
  type IntegrationRouteSource,
  type IntegrationRouteStatus,
} from './contracts';

/**
 * Stable provider-family vocabulary for the agent surfaces. Vendor-specific
 * connection tables retain their historic names behind this boundary.
 */
export const INTEGRATION_PROVIDER_INPUTS = [
  'email',
  'search-console',
  'bing',
  'yandex',
  'github',
  'stripe',
] as const;

export const integrationProviderSchema = z.enum(INTEGRATION_PROVIDER_INPUTS);
export type IntegrationProviderInput = z.infer<typeof integrationProviderSchema>;
export type IntegrationProvider =
  | 'email'
  | 'google_gsc'
  | 'bing_webmaster'
  | 'yandex_webmaster'
  | 'github'
  | 'stripe';
export type IntegrationCapability =
  | 'email_send'
  | 'email_receive'
  | 'search_analytics'
  | 'url_submission'
  | 'repository_source'
  | 'payments';

export function normalizeIntegrationProvider(value: unknown): IntegrationProvider | null {
  if (typeof value !== 'string') return null;
  switch (value.trim().toLowerCase()) {
    case 'email':
      return 'email';
    case 'search-console':
    case 'search_console':
    case 'google_gsc':
    case 'gsc':
      return 'google_gsc';
    case 'bing':
    case 'bing-webmaster':
    case 'bing_webmaster':
      return 'bing_webmaster';
    case 'yandex':
    case 'yandex-webmaster':
    case 'yandex_webmaster':
      return 'yandex_webmaster';
    case 'github':
      return 'github';
    case 'stripe':
      return 'stripe';
    default:
      return null;
  }
}

export type IntegrationListItem = {
  provider: IntegrationProvider;
  grant_uid: string | null;
  capability: IntegrationCapability;
  grant_status: IntegrationGrantStatus;
  binding_status: IntegrationBindingStatus;
  effective_route: { source: IntegrationRouteSource; status: IntegrationRouteStatus };
  health: { status: IntegrationHealthStatus; checked_at: string | null };
  provider_freshness: { status: IntegrationFreshnessStatus; evidence_at: string | null };
  sync_freshness: { status: IntegrationFreshnessStatus; last_sync_at: string | null };
  coverage: { status: IntegrationCoverageStatus; permission_lost: boolean };
  last_activity_at: string | null;
  manage_url: string;
};

export type IntegrationDoctorCheck = {
  code:
    | 'grant_validity'
    | 'grant_binding_consistency'
    | 'effective_route_drift'
    | 'sync_freshness'
    | 'permission_scope';
  status: IntegrationDoctorStatus;
  message: string;
  observed: Record<string, unknown>;
  remediation: {
    code: string;
    message: string;
    level: 'auto' | 'confirm' | 'provider_console' | 'admin';
    action: 'open_manage_url' | 'retry_readback';
  };
};

export type IntegrationDoctorResponse = {
  provider: IntegrationProvider;
  grant_uid?: string | null;
  site_id?: number;
  aggregate: IntegrationDoctorAggregate;
  checks: IntegrationDoctorCheck[];
  checked_at: string;
  manage_url: string;
};

export type IntegrationListResponse = { items: IntegrationListItem[] };

function providerSlug(provider: IntegrationProvider): string {
  if (provider === 'google_gsc') return 'search-console';
  if (provider === 'bing_webmaster') return 'bing';
  if (provider === 'yandex_webmaster') return 'yandex';
  return provider;
}

export function manageUrl(provider: IntegrationProvider, siteId?: number): string {
  if (provider === 'github' && siteId == null) return '/settings/integrations/github';
  const slug = providerSlug(provider);
  return siteId == null
    ? `/settings/integrations/${slug}`
    : `/sites/${siteId}/integrations/${slug}`;
}

function emptyItem(
  provider: IntegrationProvider,
  capability: IntegrationCapability,
  siteId?: number,
): IntegrationListItem {
  return {
    provider,
    grant_uid: null,
    capability,
    grant_status: 'not_connected',
    binding_status: 'unconfigured',
    effective_route: { source: 'none', status: 'unconfigured' },
    health: { status: 'unknown', checked_at: null },
    provider_freshness: { status: 'unknown', evidence_at: null },
    sync_freshness: { status: 'missing', last_sync_at: null },
    coverage: { status: 'unknown', permission_lost: false },
    last_activity_at: null,
    manage_url: manageUrl(provider, siteId),
  };
}

/** Pure fixture/helper kept exported so contract tests can pin the agent shape
 * without opening a database connection. */
export function unconfiguredIntegrationItem(
  provider: IntegrationProvider,
  capability: IntegrationCapability,
  siteId?: number,
): IntegrationListItem {
  return emptyItem(provider, capability, siteId);
}

export function capabilityFor(provider: IntegrationProvider): IntegrationCapability[] {
  if (provider === 'email') return ['email_send', 'email_receive'];
  if (provider === 'bing_webmaster' || provider === 'yandex_webmaster')
    return ['search_analytics', 'url_submission'];
  if (provider === 'github') return ['repository_source'];
  if (provider === 'stripe') return ['payments'];
  return ['search_analytics'];
}

function uniqueGrantUids(items: IntegrationListItem[]): string[] {
  return [
    ...new Set(items.map((item) => item.grant_uid).filter((uid): uid is string => Boolean(uid))),
  ];
}

function checkFor(
  code: IntegrationDoctorCheck['code'],
  status: IntegrationDoctorStatus,
  observed: Record<string, unknown>,
): IntegrationDoctorCheck {
  const messages: Record<IntegrationDoctorCheck['code'], string> = {
    grant_validity:
      status === 'pass'
        ? 'The provider grant is available.'
        : 'Connect or reconnect the provider grant.',
    grant_binding_consistency:
      status === 'pass'
        ? 'The selected grant and site binding agree.'
        : 'Review the provider grant and site binding.',
    effective_route_drift:
      status === 'pass'
        ? 'The configured route is the effective route.'
        : 'The configured route is not active.',
    sync_freshness:
      status === 'pass'
        ? 'Recent local sync evidence is available.'
        : 'Local sync evidence is missing or stale.',
    permission_scope:
      status === 'pass'
        ? 'The last permission health snapshot passed.'
        : 'Provider permission health needs review.',
  };
  const remediation =
    code === 'sync_freshness'
      ? {
          code: 'retry_readback',
          message: 'Retry the readback from the provider page.',
          level: 'auto' as const,
          action: 'retry_readback' as const,
        }
      : {
          code: 'open_manage_url',
          message: 'Open the integration page to review this state.',
          level: 'admin' as const,
          action: 'open_manage_url' as const,
        };
  return { code, status, message: messages[code], observed, remediation };
}

function aggregateFor(items: IntegrationListItem[]): IntegrationDoctorAggregate {
  const grantFail = items.some((item) => item.grant_status !== 'active');
  const routeActive = items.some(
    (item) =>
      item.effective_route.status === 'active' || item.effective_route.status === 'observed',
  );
  const activeGrantWithoutRoute = items.some(
    (item) =>
      item.grant_status === 'active' &&
      item.binding_status !== 'disabled' &&
      item.effective_route.status === 'unconfigured',
  );
  const pendingBinding = items.some((item) =>
    ['draft', 'provisioning', 'pending'].includes(item.binding_status),
  );
  const attention = items.some(
    (item) =>
      item.effective_route.status === 'attention' ||
      (item.effective_route.source !== 'managed' &&
        item.effective_route.status !== 'unconfigured') ||
      item.binding_status === 'error' ||
      item.health.status === 'fail' ||
      item.sync_freshness.status === 'stale',
  );
  if (grantFail && !routeActive) return 'blocked';
  if (pendingBinding) return 'needs_attention';
  if (activeGrantWithoutRoute) return 'needs_attention';
  if (
    !routeActive &&
    items.every(
      (item) => item.binding_status === 'unconfigured' || item.binding_status === 'disabled',
    )
  ) {
    return grantFail ? 'blocked' : 'needs_attention';
  }
  return attention || grantFail ? 'needs_attention' : 'ready';
}

function doctorFromItems(
  provider: IntegrationProvider,
  items: IntegrationListItem[],
  siteId?: number,
): IntegrationDoctorResponse {
  const grantStatus: IntegrationDoctorStatus = items.every((item) => item.grant_status === 'active')
    ? 'pass'
    : items.some(
          (item) =>
            item.grant_status === 'not_connected' ||
            item.grant_status === 'reconnect_required' ||
            item.grant_status === 'revocation_failed',
        )
      ? 'fail'
      : 'warn';
  const bindingStatus: IntegrationDoctorStatus = items.every(
    (item) => item.binding_status === 'active',
  )
    ? 'pass'
    : items.some((item) => item.binding_status === 'error')
      ? 'fail'
      : 'warn';
  const routeStatus: IntegrationDoctorStatus = items.some(
    (item) => item.effective_route.status === 'active',
  )
    ? 'pass'
    : items.some(
          (item) =>
            item.effective_route.status === 'observed' ||
            item.effective_route.status === 'attention',
        )
      ? 'warn'
      : 'fail';
  const syncStatus: IntegrationDoctorStatus =
    items.every(
      (item) => item.sync_freshness.status === 'fresh' || item.sync_freshness.status === 'unknown',
    ) && items.some((item) => item.sync_freshness.status === 'fresh')
      ? 'pass'
      : items.some((item) => item.sync_freshness.status === 'stale')
        ? 'warn'
        : 'fail';
  const permissionStatus: IntegrationDoctorStatus = items.some(
    (item) => item.health.status === 'fail',
  )
    ? 'fail'
    : items.every((item) => item.health.status === 'ok')
      ? 'pass'
      : 'warn';
  const manage = manageUrl(provider, siteId);
  const checks = [
    checkFor('grant_validity', grantStatus, {
      statuses: [...new Set(items.map((item) => item.grant_status))],
    }),
    checkFor('grant_binding_consistency', bindingStatus, {
      statuses: [...new Set(items.map((item) => item.binding_status))],
    }),
    checkFor('effective_route_drift', routeStatus, {
      sources: [...new Set(items.map((item) => item.effective_route.source))],
    }),
    checkFor('sync_freshness', syncStatus, {
      statuses: [...new Set(items.map((item) => item.sync_freshness.status))],
    }),
    checkFor('permission_scope', permissionStatus, {
      statuses: [...new Set(items.map((item) => item.health.status))],
    }),
  ];
  return {
    provider,
    ...(siteId == null ? {} : { site_id: siteId }),
    grant_uid: uniqueGrantUids(items).length === 1 ? uniqueGrantUids(items)[0] : null,
    aggregate: aggregateFor(items),
    checks,
    checked_at: new Date().toISOString(),
    manage_url: manage,
  };
}

export function summarizeIntegrationDoctor(
  provider: IntegrationProvider,
  items: IntegrationListItem[],
  siteId?: number,
): IntegrationDoctorResponse {
  return doctorFromItems(provider, items, siteId);
}
