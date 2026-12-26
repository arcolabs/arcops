import { and, eq, ne } from 'drizzle-orm';

import {
  bingProviderConnections,
  bingSiteBindings,
  emailProviderConnections,
  emailSiteChannels,
  gscSiteLinks,
  gscWorkspaceConnections,
  githubSiteBindings,
  githubWorkspaceConnections,
  sites,
  stripeAccountClaimGenerations,
  stripeAccountMappings,
  stripeAccountOwnership,
  stripeProviderConnections,
  stripeSiteBindings,
  yandexProviderConnections,
  yandexSiteBindings,
} from '@/db/schema';
import { systemDb } from '@/lib/db/tenant';
import { getGscSiteDoctor } from '@/lib/gsc';
import { getGithubSiteState, githubAppAvailable } from '@/lib/github-app';
import { bingIntegrationV2Enabled, getBingDoctor } from '@/lib/bing';
import { getYandexDoctor, yandexIntegrationEnabled } from '@/lib/yandex';
import { stripeDoctor, stripeIntegrationV2Enabled } from '@/lib/stripe-control-plane';
import { emailV2Enabled } from '@/lib/email-integrations/contracts';
import {
  getEffectiveEmailRouting,
  type EffectiveEmailRouting,
} from '@/lib/email-integrations/effective-routing';
import {
  INTEGRATION_BINDING_STATUSES,
  INTEGRATION_FRESHNESS_STATUSES,
  INTEGRATION_GRANT_STATUSES,
  INTEGRATION_HEALTH_STATUSES,
  type IntegrationBindingStatus,
  type IntegrationFreshnessStatus,
  type IntegrationGrantStatus,
  type IntegrationHealthStatus,
  type IntegrationRouteSource,
  type IntegrationRouteStatus,
} from './contracts';
import { INTEGRATION_ERROR_SPECS } from './errors';
import {
  capabilityFor,
  integrationProviderSchema,
  manageUrl,
  normalizeIntegrationProvider,
  summarizeIntegrationDoctor,
  unconfiguredIntegrationItem,
  type IntegrationCapability,
  type IntegrationDoctorResponse,
  type IntegrationListItem,
  type IntegrationListResponse,
  type IntegrationProvider,
} from './readback-contract';

export {
  INTEGRATION_PROVIDER_INPUTS,
  integrationProviderSchema,
  normalizeIntegrationProvider,
  summarizeIntegrationDoctor,
  unconfiguredIntegrationItem,
} from './readback-contract';
export type {
  IntegrationCapability,
  IntegrationDoctorResponse,
  IntegrationListItem,
  IntegrationListResponse,
  IntegrationProvider,
  IntegrationProviderInput,
} from './readback-contract';

export class IntegrationReadbackError extends Error {
  constructor(
    public readonly code:
      | 'provider_not_supported'
      | 'grant_selection_required'
      | 'grant_binding_mismatch'
      | 'site_not_found'
      | 'provider_request_failed',
    public readonly httpStatus: number,
    public readonly detail?: Record<string, unknown>,
  ) {
    super(
      code === 'site_not_found'
        ? 'Site not found.'
        : (INTEGRATION_ERROR_SPECS[code as keyof typeof INTEGRATION_ERROR_SPECS]?.message ??
            'The integration readback failed.'),
    );
    this.name = 'IntegrationReadbackError';
  }
}

type Timestamp = Date | null | undefined;

function iso(value: Timestamp): string | null {
  return value instanceof Date ? value.toISOString() : value ? new Date(value).toISOString() : null;
}

function grantStatus(value: unknown): IntegrationGrantStatus {
  if (typeof value !== 'string' || !value) return 'not_connected';
  if ((INTEGRATION_GRANT_STATUSES as readonly string[]).includes(value))
    return value as IntegrationGrantStatus;
  return 'error';
}

function bindingStatus(value: unknown): IntegrationBindingStatus {
  if (typeof value !== 'string' || !value) return 'unconfigured';
  if (value === 'pending_dns' || value === 'pending_provider') return 'pending';
  if ((INTEGRATION_BINDING_STATUSES as readonly string[]).includes(value))
    return value as IntegrationBindingStatus;
  return 'error';
}

function healthStatus(value: unknown): IntegrationHealthStatus {
  return typeof value === 'string' &&
    (INTEGRATION_HEALTH_STATUSES as readonly string[]).includes(value)
    ? (value as IntegrationHealthStatus)
    : 'unknown';
}

function freshnessStatus(value: unknown): IntegrationFreshnessStatus {
  return typeof value === 'string' &&
    (INTEGRATION_FRESHNESS_STATUSES as readonly string[]).includes(value)
    ? (value as IntegrationFreshnessStatus)
    : 'unknown';
}

function maskUid(uid: string): string {
  if (uid.length <= 10) return `${uid.slice(0, 3)}…`;
  return `${uid.slice(0, 6)}…${uid.slice(-4)}`;
}

function syncFromGsc(
  status: string | undefined,
  lastSyncAt: Timestamp,
): IntegrationFreshnessStatus {
  if (status === 'pass') return 'fresh';
  if (status === 'attention') return 'stale';
  return lastSyncAt ? 'stale' : 'missing';
}

function syncFromAge(lastSyncAt: Timestamp, maxAgeMs: number): IntegrationFreshnessStatus {
  if (!lastSyncAt) return 'missing';
  return Date.now() - new Date(lastSyncAt).getTime() <= maxAgeMs ? 'fresh' : 'stale';
}

function itemFromGrant(input: {
  provider: IntegrationProvider;
  capability: IntegrationCapability;
  grantUid: string | null;
  grant: IntegrationGrantStatus;
  binding: IntegrationBindingStatus;
  source: IntegrationRouteSource;
  route: IntegrationRouteStatus;
  health: IntegrationHealthStatus;
  healthAt?: Timestamp;
  providerFreshness?: IntegrationFreshnessStatus;
  providerEvidenceAt?: Timestamp;
  sync?: IntegrationFreshnessStatus;
  syncAt?: Timestamp;
  permissionLost?: boolean;
  lastActivityAt?: Timestamp;
  siteId?: number;
}): IntegrationListItem {
  return {
    provider: input.provider,
    grant_uid: input.grantUid,
    capability: input.capability,
    grant_status: input.grant,
    binding_status: input.binding,
    effective_route: { source: input.source, status: input.route },
    health: { status: input.health, checked_at: iso(input.healthAt) },
    provider_freshness: {
      status: input.providerFreshness ?? 'unknown',
      evidence_at: iso(input.providerEvidenceAt),
    },
    sync_freshness: { status: input.sync ?? 'unknown', last_sync_at: iso(input.syncAt) },
    coverage: { status: 'unknown', permission_lost: input.permissionLost ?? false },
    last_activity_at: iso(input.lastActivityAt),
    manage_url: manageUrl(input.provider, input.siteId),
  };
}

type WorkspaceRows = Awaited<ReturnType<typeof loadWorkspaceRows>>;

async function loadWorkspaceRows(orgId: string) {
  const [
    email,
    gsc,
    bing,
    yandex,
    github,
    stripe,
    channels,
    gscBindings,
    bingBindings,
    yandexBindings,
    githubBindings,
    stripeBindings,
    stripeRuntimeBindings,
  ] = await Promise.all([
    systemDb
      .select({
        id: emailProviderConnections.id,
        uid: emailProviderConnections.connectionUid,
        provider: emailProviderConnections.provider,
        status: emailProviderConnections.status,
        health: emailProviderConnections.lastHealthStatus,
        healthAt: emailProviderConnections.lastHealthCheckAt,
      })
      .from(emailProviderConnections)
      .where(eq(emailProviderConnections.orgId, orgId)),
    systemDb
      .select({
        id: gscWorkspaceConnections.id,
        uid: gscWorkspaceConnections.connectionUid,
        status: gscWorkspaceConnections.status,
        health: gscWorkspaceConnections.lastHealthStatus,
        healthAt: gscWorkspaceConnections.lastHealthCheckAt,
      })
      .from(gscWorkspaceConnections)
      .where(eq(gscWorkspaceConnections.orgId, orgId)),
    systemDb
      .select({
        id: bingProviderConnections.id,
        uid: bingProviderConnections.connectionUid,
        status: bingProviderConnections.status,
        health: bingProviderConnections.lastHealthStatus,
        healthAt: bingProviderConnections.lastHealthCheckAt,
      })
      .from(bingProviderConnections)
      .where(eq(bingProviderConnections.orgId, orgId)),
    systemDb
      .select({
        id: yandexProviderConnections.id,
        uid: yandexProviderConnections.connectionUid,
        status: yandexProviderConnections.status,
        health: yandexProviderConnections.lastHealthStatus,
        healthAt: yandexProviderConnections.lastHealthCheckAt,
      })
      .from(yandexProviderConnections)
      .where(eq(yandexProviderConnections.orgId, orgId)),
    systemDb
      .select({
        id: githubWorkspaceConnections.id,
        uid: githubWorkspaceConnections.connectionUid,
        status: githubWorkspaceConnections.status,
        health: githubWorkspaceConnections.lastHealthStatus,
        healthAt: githubWorkspaceConnections.lastHealthCheckAt,
      })
      .from(githubWorkspaceConnections)
      .where(eq(githubWorkspaceConnections.orgId, orgId)),
    systemDb
      .select({
        id: stripeProviderConnections.id,
        uid: stripeProviderConnections.connectionUid,
        status: stripeProviderConnections.status,
      })
      .from(stripeProviderConnections)
      .where(eq(stripeProviderConnections.orgId, orgId)),
    systemDb
      .select({
        connectionId: emailSiteChannels.connectionId,
        direction: emailSiteChannels.direction,
        status: emailSiteChannels.status,
        health: emailSiteChannels.lastHealthStatus,
        healthAt: emailSiteChannels.lastHealthCheckAt,
      })
      .from(emailSiteChannels)
      .where(and(eq(emailSiteChannels.orgId, orgId), ne(emailSiteChannels.status, 'disabled'))),
    systemDb
      .select({
        connectionId: gscSiteLinks.workspaceConnectionId,
        status: gscSiteLinks.status,
        lastSyncAt: gscSiteLinks.lastSyncAt,
      })
      .from(gscSiteLinks)
      .where(eq(gscSiteLinks.orgId, orgId)),
    systemDb
      .select({
        connectionId: bingSiteBindings.connectionId,
        status: bingSiteBindings.status,
        lastSyncAt: bingSiteBindings.lastSyncAt,
      })
      .from(bingSiteBindings)
      .where(eq(bingSiteBindings.orgId, orgId)),
    systemDb
      .select({
        connectionId: yandexSiteBindings.connectionId,
        status: yandexSiteBindings.status,
        lastSyncAt: yandexSiteBindings.lastSyncAt,
      })
      .from(yandexSiteBindings)
      .where(eq(yandexSiteBindings.orgId, orgId)),
    systemDb
      .select({
        connectionId: githubSiteBindings.connectionId,
        status: githubSiteBindings.status,
        lastSyncAt: githubSiteBindings.lastVerifiedAt,
      })
      .from(githubSiteBindings)
      .where(eq(githubSiteBindings.orgId, orgId)),
    systemDb
      .select({
        connectionId: stripeSiteBindings.connectionId,
        status: stripeSiteBindings.status,
        health: stripeSiteBindings.lastHealthStatus,
        healthAt: stripeSiteBindings.lastHealthCheckAt,
        lastSyncAt: sites.stripeLastReconciledAt,
      })
      .from(stripeSiteBindings)
      .leftJoin(
        sites,
        and(eq(sites.id, stripeSiteBindings.siteId), eq(sites.orgId, stripeSiteBindings.orgId)),
      )
      .where(eq(stripeSiteBindings.orgId, orgId)),
    systemDb
      .select({
        connectionId: stripeSiteBindings.connectionId,
        siteId: stripeSiteBindings.siteId,
        bindingStatus: stripeSiteBindings.status,
        claimVersion: stripeSiteBindings.claimVersion,
        ownershipStatus: stripeAccountOwnership.status,
        currentClaimVersion: stripeAccountOwnership.currentClaimVersion,
        generationStatus: stripeAccountClaimGenerations.status,
        generationSiteId: stripeAccountClaimGenerations.activeSiteId,
        mappingStatus: stripeAccountMappings.status,
        mappingClaimVersion: stripeAccountMappings.claimVersion,
        mappingSiteId: stripeAccountMappings.siteId,
      })
      .from(stripeSiteBindings)
      .leftJoin(
        stripeAccountOwnership,
        eq(stripeAccountOwnership.id, stripeSiteBindings.ownershipId),
      )
      .leftJoin(
        stripeAccountClaimGenerations,
        and(
          eq(stripeAccountClaimGenerations.orgId, stripeSiteBindings.orgId),
          eq(stripeAccountClaimGenerations.ownershipId, stripeSiteBindings.ownershipId),
          eq(stripeAccountClaimGenerations.claimVersion, stripeSiteBindings.claimVersion),
        ),
      )
      .leftJoin(
        stripeAccountMappings,
        and(
          eq(stripeAccountMappings.orgId, stripeSiteBindings.orgId),
          eq(stripeAccountMappings.siteId, stripeSiteBindings.siteId),
          eq(stripeAccountMappings.ownershipId, stripeSiteBindings.ownershipId),
          eq(stripeAccountMappings.claimVersion, stripeSiteBindings.claimVersion),
          eq(stripeAccountMappings.status, 'active'),
        ),
      )
      .where(eq(stripeSiteBindings.orgId, orgId)),
  ]);
  return {
    email,
    gsc,
    bing,
    yandex,
    github,
    stripe,
    channels,
    gscBindings,
    bingBindings,
    yandexBindings,
    githubBindings,
    stripeBindings,
    stripeRuntimeBindings,
  };
}

function workspaceItems(rows: WorkspaceRows, siteId?: number): IntegrationListItem[] {
  const items: IntegrationListItem[] = [];
  const emailByProvider = rows.email;
  for (const provider of [
    'email',
    'google_gsc',
    'bing_webmaster',
    'yandex_webmaster',
    'github',
    'stripe',
  ] as const) {
    if (provider === 'email') {
      if (emailByProvider.length === 0) {
        for (const capability of capabilityFor(provider))
          items.push(unconfiguredIntegrationItem(provider, capability, siteId));
        continue;
      }
      for (const grant of emailByProvider) {
        for (const capability of capabilityFor(provider)) {
          const direction = capability === 'email_send' ? 'send' : 'receive';
          const channel = rows.channels.find(
            (candidate) => candidate.connectionId === grant.id && candidate.direction === direction,
          );
          const binding = channel ? bindingStatus(channel.status) : 'unconfigured';
          const emailRuntimeEnabled = emailV2Enabled();
          const runtimeActive =
            emailRuntimeEnabled && channel?.status === 'active' && grant.status === 'active';
          const route = runtimeActive
            ? 'active'
            : emailRuntimeEnabled && channel?.status === 'error'
              ? 'attention'
              : 'unconfigured';
          items.push(
            itemFromGrant({
              provider,
              capability,
              grantUid: grant.uid,
              grant: grantStatus(grant.status),
              binding,
              source: route === 'unconfigured' ? 'none' : 'managed',
              route,
              health: healthStatus(channel?.health ?? grant.health),
              healthAt: channel?.healthAt ?? grant.healthAt,
              sync: 'unknown',
              siteId,
            }),
          );
        }
      }
      continue;
    }

    const grants =
      provider === 'google_gsc'
        ? rows.gsc
        : provider === 'bing_webmaster'
          ? rows.bing
          : provider === 'yandex_webmaster'
            ? rows.yandex
            : provider === 'github'
              ? rows.github
              : rows.stripe;
    if (grants.length === 0) {
      for (const capability of capabilityFor(provider))
        items.push(unconfiguredIntegrationItem(provider, capability, siteId));
      continue;
    }
    for (const grant of grants) {
      for (const capability of capabilityFor(provider)) {
        const bindings =
          provider === 'google_gsc'
            ? rows.gscBindings.filter((binding) => binding.connectionId === grant.id)
            : provider === 'bing_webmaster'
              ? rows.bingBindings.filter((binding) => binding.connectionId === grant.id)
              : provider === 'yandex_webmaster'
                ? rows.yandexBindings.filter((binding) => binding.connectionId === grant.id)
                : provider === 'github'
                  ? rows.githubBindings.filter((binding) => binding.connectionId === grant.id)
                  : rows.stripeBindings.filter((binding) => binding.connectionId === grant.id);
        const active = bindings.some((binding) => binding.status === 'active');
        const pending = bindings.some(
          (binding) =>
            binding.status !== null &&
            ['draft', 'provisioning', 'pending'].includes(binding.status),
        );
        const errored = bindings.some((binding) => binding.status === 'error');
        const latestSync = bindings.reduce<Date | null>((latest, binding) => {
          if (!('lastSyncAt' in binding) || !binding.lastSyncAt) return latest;
          return !latest || binding.lastSyncAt > latest ? binding.lastSyncAt : latest;
        }, null);
        const stripeRuntimeActive =
          provider === 'stripe' &&
          stripeIntegrationV2Enabled() &&
          grant.status === 'active' &&
          rows.stripeRuntimeBindings.some(
            (binding) =>
              binding.connectionId === grant.id &&
              binding.bindingStatus === 'active' &&
              binding.ownershipStatus === 'claimed' &&
              binding.currentClaimVersion === binding.claimVersion &&
              binding.generationStatus === 'active' &&
              binding.generationSiteId === binding.siteId &&
              binding.mappingStatus === 'active' &&
              binding.mappingClaimVersion === binding.claimVersion &&
              binding.mappingSiteId === binding.siteId,
          );
        const runtimeActive =
          provider === 'google_gsc'
            ? grant.status === 'active' && active
            : provider === 'bing_webmaster'
              ? bingIntegrationV2Enabled() && grant.status === 'active' && active
              : provider === 'yandex_webmaster'
                ? yandexIntegrationEnabled() && grant.status === 'active' && active
                : provider === 'github'
                  ? githubAppAvailable() && grant.status === 'active' && active
                  : stripeRuntimeActive;
        items.push(
          itemFromGrant({
            provider,
            capability,
            grantUid: grant.uid,
            grant: grantStatus(grant.status),
            binding: active ? 'active' : errored ? 'error' : pending ? 'pending' : 'unconfigured',
            source: runtimeActive ? 'managed' : 'none',
            route: runtimeActive ? 'active' : errored ? 'attention' : 'unconfigured',
            health: healthStatus('health' in grant ? grant.health : null),
            healthAt: ('healthAt' in grant ? grant.healthAt : null) as Timestamp,
            sync: latestSync ? syncFromAge(latestSync, 72 * 60 * 60 * 1_000) : 'missing',
            syncAt: latestSync,
            siteId,
          }),
        );
      }
    }
  }
  return items;
}

async function siteExists(orgId: string, siteId: number): Promise<boolean> {
  const [row] = await systemDb
    .select({ id: sites.id })
    .from(sites)
    .where(and(eq(sites.orgId, orgId), eq(sites.id, siteId)))
    .limit(1);
  return Boolean(row);
}

function routeFromEmail(
  route: EffectiveEmailRouting,
  provider: IntegrationProvider,
  siteId: number,
  grant: IntegrationGrantStatus,
): IntegrationListItem {
  const source: IntegrationRouteSource =
    route.source === 'v2'
      ? 'managed'
      : route.source === 'legacy_integration'
        ? 'compatibility'
        : route.source === 'legacy_cloudflare_worker'
          ? 'legacy_observed'
          : route.source === 'legacy_cloudflare_fallback'
            ? 'legacy_fallback'
            : 'none';
  const binding =
    route.source === 'none' ? 'unconfigured' : route.status === 'attention' ? 'error' : 'active';
  return itemFromGrant({
    provider,
    capability: route.direction === 'send' ? 'email_send' : 'email_receive',
    grantUid: route.connection_uid,
    grant,
    binding,
    source,
    route: route.status,
    health: healthStatus(route.health.status),
    healthAt: route.health.checked_at,
    sync: 'unknown',
    lastActivityAt: route.last_activity_at,
    siteId,
  });
}

async function siteItems(orgId: string, siteId: number): Promise<IntegrationListItem[]> {
  if (!(await siteExists(orgId, siteId))) throw new IntegrationReadbackError('site_not_found', 404);
  const [email, emailGrants, gsc, bing, yandex, github, githubGrants, stripe] = await Promise.all([
    getEffectiveEmailRouting(orgId, siteId),
    systemDb
      .select({
        uid: emailProviderConnections.connectionUid,
        status: emailProviderConnections.status,
      })
      .from(emailProviderConnections)
      .where(eq(emailProviderConnections.orgId, orgId)),
    getGscSiteDoctor(siteId),
    getBingDoctor(siteId),
    getYandexDoctor(siteId, orgId),
    getGithubSiteState(orgId, siteId),
    systemDb
      .select({
        uid: githubWorkspaceConnections.connectionUid,
        status: githubWorkspaceConnections.status,
        health: githubWorkspaceConnections.lastHealthStatus,
        healthAt: githubWorkspaceConnections.lastHealthCheckAt,
      })
      .from(githubWorkspaceConnections)
      .where(eq(githubWorkspaceConnections.orgId, orgId)),
    stripeDoctor(siteId),
  ]);
  const items: IntegrationListItem[] = [];
  const emailGrantStatus = new Map(
    emailGrants.map((grant) => [grant.uid, grantStatus(grant.status)]),
  );
  for (const route of email) {
    const grant = route.connection_uid
      ? (emailGrantStatus.get(route.connection_uid) ?? 'error')
      : 'not_connected';
    items.push(routeFromEmail(route, 'email', siteId, grant));
  }

  const gscChecks = new Map((gsc?.checks ?? []).map((check) => [check.code, check]));
  const gscRoute = gsc?.effective_route;
  const gscRouteStatus = String(gscRoute?.status ?? 'unconfigured');
  items.push(
    itemFromGrant({
      provider: 'google_gsc',
      capability: 'search_analytics',
      grantUid: gsc?.grant_uid ?? null,
      grant: grantStatus(gsc?.grant_status),
      binding: gscRouteStatus === 'pass' ? 'active' : 'unconfigured',
      source:
        gscRoute?.source === 'workspace'
          ? 'managed'
          : gscRoute?.source === 'site_legacy'
            ? 'legacy_observed'
            : 'none',
      route:
        gscRouteStatus === 'pass'
          ? 'active'
          : gscRouteStatus === 'attention'
            ? 'attention'
            : 'unconfigured',
      health: gscChecks.get('permission_scope')?.status === 'pass' ? 'ok' : 'unknown',
      sync: syncFromGsc(gscChecks.get('sync_freshness')?.status, gsc?.sync_at),
      syncAt: gsc?.sync_at,
      siteId,
    }),
  );

  const bingRoute = bing?.effective_route;
  const bingSync = freshnessStatus(bing?.sync_freshness);
  for (const capability of capabilityFor('bing_webmaster')) {
    items.push(
      itemFromGrant({
        provider: 'bing_webmaster',
        capability,
        grantUid: bing?.grant_uid ?? null,
        grant: grantStatus(bing?.grant?.status),
        binding: bindingStatus(bing?.binding?.status),
        source: bingRoute?.source === 'managed' ? 'managed' : 'none',
        route:
          bingRoute?.status === 'active'
            ? 'active'
            : bing?.aggregate === 'needs_attention'
              ? 'attention'
              : 'unconfigured',
        health: healthStatus(bing?.health?.status),
        healthAt: bing?.health?.checked_at,
        sync: bingSync,
        permissionLost: Boolean(bing?.permission_lost),
        siteId,
      }),
    );
  }

  const yandexRoute = yandex?.effective_route;
  const yandexSync = freshnessStatus(yandex?.sync_freshness);
  for (const capability of capabilityFor('yandex_webmaster')) {
    items.push(
      itemFromGrant({
        provider: 'yandex_webmaster',
        capability,
        grantUid: yandex?.grant_uid ?? null,
        grant: grantStatus(yandex?.grant?.status),
        binding: bindingStatus(yandex?.binding?.status),
        source: yandexRoute?.source === 'managed' ? 'managed' : 'none',
        route:
          yandexRoute?.status === 'active'
            ? 'active'
            : yandex?.aggregate === 'needs_attention'
              ? 'attention'
              : 'unconfigured',
        health: healthStatus(yandex?.health?.status),
        healthAt: yandex?.health?.checked_at,
        sync: yandexSync,
        permissionLost: Boolean(yandex?.permission_lost),
        siteId,
      }),
    );
  }

  const githubGrant = github
    ? githubGrants.find((grant) => grant.uid === github.connectionUid)
    : (githubGrants.find((grant) => grant.status === 'active') ?? githubGrants[0]);
  const githubSourceMatches = Boolean(
    github?.sourceRepositoryUrl === `${github?.repositoryHtmlUrl}.git`,
  );
  const githubGrantStatus = grantStatus(github?.installationStatus ?? githubGrant?.status);
  const githubBindingStatus = bindingStatus(github?.bindingStatus);
  const githubRouteActive =
    githubGrantStatus === 'active' &&
    githubAppAvailable() &&
    githubBindingStatus === 'active' &&
    githubSourceMatches;
  items.push(
    itemFromGrant({
      provider: 'github',
      capability: 'repository_source',
      grantUid: github?.connectionUid ?? githubGrant?.uid ?? null,
      grant: githubGrantStatus,
      binding: githubBindingStatus,
      source: githubRouteActive ? 'managed' : 'none',
      route: githubRouteActive
        ? 'active'
        : github && (githubBindingStatus === 'error' || !githubSourceMatches)
          ? 'attention'
          : 'unconfigured',
      health: healthStatus(githubGrant?.health),
      healthAt: githubGrant?.healthAt,
      sync: github?.lastVerifiedAt ? 'fresh' : 'missing',
      syncAt: github?.lastVerifiedAt,
      siteId,
    }),
  );

  const stripeRoute = stripe?.effective_route;
  items.push(
    itemFromGrant({
      provider: 'stripe',
      capability: 'payments',
      grantUid: stripe?.grant_uid ?? null,
      grant: grantStatus(stripe?.grant_status),
      binding: bindingStatus(stripe?.binding_status),
      source:
        stripeRoute?.source === 'managed'
          ? 'managed'
          : stripeRoute?.source === 'legacy_observed'
            ? 'legacy_observed'
            : 'none',
      route: stripeRoute?.status === 'active' ? 'active' : 'unconfigured',
      health: healthStatus(
        stripe?.checks?.find((check) => check.code === 'grant_validity')?.status === 'pass'
          ? 'ok'
          : null,
      ),
      sync: 'unknown',
      siteId,
    }),
  );
  return items;
}

function uniqueGrantUids(items: IntegrationListItem[]): string[] {
  return [
    ...new Set(items.map((item) => item.grant_uid).filter((uid): uid is string => Boolean(uid))),
  ];
}

export async function listIntegrationReadback(input: {
  orgId: string;
  siteId?: number | null;
}): Promise<IntegrationListResponse> {
  if (input.siteId != null) return { items: await siteItems(input.orgId, input.siteId) };
  return { items: workspaceItems(await loadWorkspaceRows(input.orgId)) };
}

export async function doctorIntegrationReadback(input: {
  orgId: string;
  provider: unknown;
  grantUid?: string | null;
  siteId?: number | null;
}): Promise<IntegrationDoctorResponse> {
  const provider = normalizeIntegrationProvider(input.provider);
  if (!provider) throw new IntegrationReadbackError('provider_not_supported', 400);
  let items: IntegrationListItem[];
  if (input.siteId != null) {
    items = (await siteItems(input.orgId, input.siteId)).filter(
      (item) => item.provider === provider,
    );
    const grantUids = uniqueGrantUids(items);
    if (input.grantUid && !grantUids.includes(input.grantUid)) {
      throw new IntegrationReadbackError('grant_binding_mismatch', 409);
    }
  } else {
    items = workspaceItems(await loadWorkspaceRows(input.orgId)).filter(
      (item) => item.provider === provider,
    );
    const grantUids = uniqueGrantUids(items);
    if (input.grantUid) {
      if (!grantUids.includes(input.grantUid))
        throw new IntegrationReadbackError('grant_binding_mismatch', 409);
      items = items.filter((item) => item.grant_uid === input.grantUid);
    } else if (grantUids.length > 1) {
      throw new IntegrationReadbackError('grant_selection_required', 409, {
        grant_uids: grantUids.map(maskUid),
      });
    }
  }
  return summarizeIntegrationDoctor(provider, items, input.siteId ?? undefined);
}
