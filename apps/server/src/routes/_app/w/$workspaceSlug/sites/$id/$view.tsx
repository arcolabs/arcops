import { createFileRoute, Navigate, useNavigate } from '@tanstack/react-router';
import { lazy, Suspense, useCallback } from 'react';
import { Empty } from '@cloudflare/kumo/components/empty';
import { LayerCard } from '@cloudflare/kumo/components/layer-card';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import {
  AnalyticsRangePicker,
  analyticsRangeFromSearch,
  analyticsRangeToSearch,
  validateAnalyticsRangeSearch,
  type AnalyticsRange,
  type AnalyticsRangeSearch,
} from '@/ui/analytics-range';
import { DashboardLoading } from '@/ui/dashboard';
import {
  canonicalSiteView,
  LEGACY_SITE_VIEWS,
  isSiteEvidenceView,
  SITE_ORGANIC_SEARCH_PROVIDERS,
  SITE_VIEWS,
  type SiteOrganicSearchProvider,
  type SiteView,
} from '@/ui/site-navigation';
import {
  activeWorkspaceId,
  siteConfigQueryOptions,
  siteFunnelsQueryOptions,
  siteRevenueQueryOptions,
  siteSummaryQueryOptions,
  siteTrafficQueryOptions,
  siteTrafficTrendQueryOptions,
  siteAnalyticsQueryOptions,
  siteGscQueryOptions,
  siteBingDoctorQueryOptions,
  siteYandexDoctorQueryOptions,
  siteCampaignsQueryOptions,
  sitePlatformBillingQueryOptions,
  siteContextQueryOptions,
} from '@/ui/query-options';
import {
  connectModalHash,
  pickOAuthCallbackSearch,
  resolveLegacySiteIntegrationRedirect,
  type OAuthCallbackSearch,
} from '@/ui/site-dashboard/connect-modal-state';
import {
  inboxFocusParam,
  inboxStatusParam,
  positiveIntParam,
  type InboxFocusMode,
  type InboxStatusFilter,
} from '@/ui/site-dashboard/inbox-params';
import { useWorkspace } from '@/ui/use-session';
import { useWorkspaceRoute } from '@/ui/workspace-route';
import { OrganicSearchLoading } from '@/ui/site-dashboard/organic-search-states';
import {
  WorkspaceInboxSkeleton,
  WorkspaceReportsSkeleton,
  WorkspaceSocialSkeleton,
} from '@/ui/loading-states';

// Heavy site views are loaded on demand. AG Charts (analytics / traffic /
// search-console / revenue) is the largest runtime dependency and must not
// ship in the shell chunk that every dashboard page downloads.
const AnalyticsView = lazy(() =>
  import('@/ui/site-dashboard/analytics-view').then((m) => ({ default: m.AnalyticsView })),
);
const CampaignsView = lazy(() =>
  import('@/ui/site-dashboard/campaigns-view').then((m) => ({ default: m.CampaignsView })),
);
const FunnelsDashboard = lazy(() =>
  import('@/ui/site-dashboard/funnels-view').then((m) => ({ default: m.FunnelsDashboard })),
);
const GscView = lazy(() =>
  import('@/ui/site-dashboard/gsc-view').then((m) => ({ default: m.GscView })),
);
const ContextView = lazy(() =>
  import('@/ui/site-dashboard/context-view').then((m) => ({ default: m.ContextView })),
);
const RevenueDashboard = lazy(() =>
  import('@/ui/site-dashboard/revenue-view').then((m) => ({ default: m.RevenueDashboard })),
);
const SiteSettingsDashboard = lazy(() =>
  import('@/ui/site-dashboard/settings-views').then((m) => ({ default: m.SiteSettingsDashboard })),
);
const TrafficDashboard = lazy(() =>
  import('@/ui/site-dashboard/traffic-view').then((m) => ({ default: m.TrafficDashboard })),
);
const InboxView = lazy(() =>
  import('@/ui/site-dashboard/inbox-view').then((m) => ({ default: m.InboxView })),
);
const OverviewView = lazy(() =>
  import('@/ui/site-dashboard/overview-view').then((m) => ({ default: m.OverviewView })),
);
const ReportsView = lazy(() =>
  import('@/ui/site-dashboard/reports-view').then((m) => ({ default: m.ReportsView })),
);
const SocialView = lazy(() =>
  import('@/ui/site-dashboard/social-view').then((m) => ({ default: m.SocialView })),
);
const V1SettingsView = lazy(() =>
  import('@/ui/site-dashboard/v1-settings-view').then((m) => ({ default: m.V1SettingsView })),
);

type SiteWorkspaceSearch = AnalyticsRangeSearch &
  OAuthCallbackSearch & {
    provider?: SiteOrganicSearchProvider;
    work?: string;
    thread?: string;
    context?: number;
    mailThread?: number;
    draft?: number;
    focus?: InboxFocusMode;
    status?: InboxStatusFilter;
    unread?: boolean;
    billing?: 'success' | 'canceled';
    checkoutSession?: string;
    billingPreview?: 'subscribed';
    subscriptionPreview?: 'unsubscribed' | 'trial' | 'active' | 'past_due' | 'included';
  };

function parseSiteSearchProvider(raw: unknown): SiteOrganicSearchProvider {
  if (raw === 'bing') return 'bing';
  if (raw === 'yandex') return 'yandex';
  return 'google';
}

function validateSiteWorkspaceSearch(search: Record<string, unknown>): SiteWorkspaceSearch {
  const range = validateAnalyticsRangeSearch(search);
  const provider =
    search.provider === 'bing' || search.provider === 'yandex'
      ? (search.provider as SiteOrganicSearchProvider)
      : undefined;
  const work = typeof search.work === 'string' && search.work.trim() ? search.work : undefined;
  const thread =
    typeof search.thread === 'string' && search.thread.trim() ? search.thread : undefined;
  const contextCandidate = Number(search.context);
  const context =
    Number.isInteger(contextCandidate) && contextCandidate > 0 ? contextCandidate : undefined;
  const billing =
    search.billing === 'success' || search.billing === 'canceled' ? search.billing : undefined;
  const checkoutSession =
    typeof search.checkoutSession === 'string' &&
    search.checkoutSession.length >= 8 &&
    search.checkoutSession.length <= 255
      ? search.checkoutSession
      : undefined;
  const billingPreview =
    search.billingPreview === 'subscribed' ? ('subscribed' as const) : undefined;
  const subscriptionPreview = ['unsubscribed', 'trial', 'active', 'past_due', 'included'].includes(
    typeof search.subscriptionPreview === 'string' ? search.subscriptionPreview : '',
  )
    ? (search.subscriptionPreview as SiteWorkspaceSearch['subscriptionPreview'])
    : undefined;
  return {
    ...range,
    ...pickOAuthCallbackSearch(search),
    provider,
    work,
    thread,
    context,
    mailThread: positiveIntParam(search.mailThread ?? search.thread),
    draft: positiveIntParam(search.draft),
    focus: inboxFocusParam(search.focus),
    status: inboxStatusParam(search.status),
    unread: search.unread === true || search.unread === 'true' ? true : undefined,
    billing,
    checkoutSession,
    billingPreview,
    subscriptionPreview,
  };
}

function siteWorkspaceSearch(
  range: AnalyticsRange,
  view: SiteView,
  provider?: SiteOrganicSearchProvider,
): SiteWorkspaceSearch {
  return {
    ...analyticsRangeToSearch(range),
    provider:
      (view === 'search-console' || view === 'reports') &&
      (provider === 'bing' || provider === 'yandex')
        ? provider
        : undefined,
  };
}

export const Route = createFileRoute('/_app/w/$workspaceSlug/sites/$id/$view')({
  validateSearch: validateSiteWorkspaceSearch,
  loaderDeps: ({ search }) => ({
    range: analyticsRangeFromSearch(search),
    provider: parseSiteSearchProvider(search.provider),
  }),
  loader: async ({ context, params, deps }) => {
    if (typeof window === 'undefined') return;
    const workspaceId = await activeWorkspaceId(context.queryClient);
    const siteId = Number(params.id);
    if (!workspaceId || !Number.isInteger(siteId)) return;

    const queries: Array<Promise<unknown>> = [];
    if (params.view === 'overview') {
      queries.push(
        context.queryClient.prefetchQuery(siteGscQueryOptions(workspaceId, siteId, deps.range)),
        context.queryClient.prefetchQuery(siteSummaryQueryOptions(workspaceId, siteId)),
      );
    } else if (params.view === 'context') {
      queries.push(context.queryClient.prefetchQuery(siteContextQueryOptions(workspaceId, siteId)));
    } else if (params.view === 'analytics') {
      queries.push(
        context.queryClient.prefetchQuery(
          siteAnalyticsQueryOptions(workspaceId, siteId, {}, deps.range),
        ),
      );
    } else if (params.view === 'traffic') {
      queries.push(
        context.queryClient.prefetchQuery(siteTrafficQueryOptions(workspaceId, siteId, deps.range)),
        context.queryClient.prefetchQuery(
          siteTrafficTrendQueryOptions(workspaceId, siteId, deps.range),
        ),
      );
    } else if (params.view === 'search-console') {
      if (deps.provider === 'bing') {
        queries.push(
          context.queryClient.prefetchQuery(siteBingDoctorQueryOptions(workspaceId, siteId)),
        );
      } else if (deps.provider === 'yandex') {
        queries.push(
          context.queryClient.prefetchQuery(siteYandexDoctorQueryOptions(workspaceId, siteId)),
        );
      } else {
        queries.push(
          context.queryClient.prefetchQuery(siteGscQueryOptions(workspaceId, siteId, deps.range)),
        );
      }
    } else if (params.view === 'campaigns') {
      queries.push(
        context.queryClient.prefetchQuery(
          siteCampaignsQueryOptions(workspaceId, siteId, deps.range),
        ),
      );
    } else if (params.view === 'revenue') {
      queries.push(
        context.queryClient.prefetchQuery(siteRevenueQueryOptions(workspaceId, siteId, deps.range)),
      );
    } else if (params.view === 'funnels') {
      queries.push(
        context.queryClient.prefetchQuery(siteFunnelsQueryOptions(workspaceId, siteId, deps.range)),
      );
    } else if (params.view === 'reports') {
      queries.push(
        context.queryClient.prefetchQuery(siteGscQueryOptions(workspaceId, siteId, deps.range)),
      );
    } else if (params.view === 'integrations' || params.view === 'settings') {
      queries.push(context.queryClient.prefetchQuery(siteConfigQueryOptions(workspaceId, siteId)));
    } else if (params.view === 'billing') {
      queries.push(
        context.queryClient.prefetchQuery(sitePlatformBillingQueryOptions(workspaceId, siteId)),
        context.queryClient.prefetchQuery(siteSummaryQueryOptions(workspaceId, siteId)),
      );
    }
    void Promise.all(queries);
  },
  component: SiteWorkspacePage,
});

function SiteWorkspacePage() {
  const { workspaceSlug, id, view: viewParam } = Route.useParams();
  const search = Route.useSearch();
  const navigate = useNavigate();
  const workspaceRoute = useWorkspaceRoute();
  const range = analyticsRangeFromSearch(search);
  const organicSearchProvider: SiteOrganicSearchProvider = parseSiteSearchProvider(search.provider);
  const selectContextNode = useCallback(
    (context: number, replace = false) => {
      void navigate({
        to: '/w/$workspaceSlug/sites/$id/$view',
        params: { workspaceSlug, id, view: 'context' },
        search: { context },
        replace,
      });
    },
    [id, navigate, workspaceSlug],
  );
  const openConnections = useCallback(
    (provider?: string) => {
      if (
        workspaceRoute.onOpenConnectAppsModal &&
        provider !== 'email' &&
        provider !== 'notifications'
      ) {
        workspaceRoute.onOpenConnectAppsModal(provider);
        return;
      }
      if (provider) {
        const redirect = resolveLegacySiteIntegrationRedirect(provider);
        if (redirect.kind === 'workspace-notifications') {
          void navigate({
            to: '/w/$workspaceSlug/settings/$section',
            params: { workspaceSlug, section: 'integrations' },
          });
          return;
        }
        if (redirect.kind === 'keep-email') {
          void navigate({
            to: '/w/$workspaceSlug/sites/$id/integrations/$integration',
            params: { workspaceSlug, id, integration: 'email' },
            search: { route: undefined },
          });
          return;
        }
        void navigate({
          to: '/w/$workspaceSlug/sites/$id/$view',
          params: { workspaceSlug, id, view: 'overview' },
          hash: redirect.hash,
        });
        return;
      }
      void navigate({
        to: '/w/$workspaceSlug/sites/$id/$view',
        params: { workspaceSlug, id, view: 'overview' },
        hash: connectModalHash(null),
      });
    },
    [id, navigate, workspaceRoute, workspaceSlug],
  );
  const siteId = Number(id);
  const workspace = useWorkspace(true);
  const workspaceId = workspace.status === 'ready' ? workspace.workspace.id : '';

  if (viewParam === 'mika' || viewParam === 'mail') {
    return (
      <Navigate
        to="/w/$workspaceSlug/inbox"
        params={{ workspaceSlug }}
        search={{
          site: siteId,
          channel: undefined,
          status: search.status,
          mailThread: search.mailThread,
          draft: search.draft,
          focus: search.focus,
        }}
        replace
      />
    );
  }

  if (
    viewParam === 'growth' ||
    viewParam === 'work' ||
    viewParam === 'calendar' ||
    viewParam === 'agent' ||
    viewParam === 'employee'
  ) {
    return (
      <Navigate
        to="/w/$workspaceSlug/overview"
        params={{ workspaceSlug }}
        search={{ site: siteId, provider: undefined, billing: undefined }}
        replace
      />
    );
  }

  if (
    LEGACY_SITE_VIEWS.includes(viewParam as (typeof LEGACY_SITE_VIEWS)[number]) ||
    !SITE_VIEWS.includes(viewParam as (typeof SITE_VIEWS)[number])
  ) {
    return (
      <Navigate
        to="/w/$workspaceSlug/sites/$id/$view"
        params={{ workspaceSlug, id, view: canonicalSiteView(viewParam) }}
        search={
          viewParam === 'context'
            ? { context: search.context }
            : siteWorkspaceSearch(range, canonicalSiteView(viewParam))
        }
        replace
      />
    );
  }
  const view = viewParam as SiteView;
  const canManageWorkspace =
    workspace.status === 'ready' &&
    (workspace.workspace.role === 'owner' || workspace.workspace.role === 'admin');
  if (view === 'billing') {
    return (
      <Navigate
        to="/w/$workspaceSlug/settings/$section"
        params={{ workspaceSlug, section: 'billing' }}
        search={{
          site: siteId,
          billing: search.billing,
          billingPreview: search.billingPreview,
        }}
        replace
      />
    );
  }
  if ((view === 'integrations' || view === 'settings') && !canManageWorkspace) {
    return (
      <div className="arcops-kumo-content">
        <LayerCard className="arcops-kumo-panel">
          <Empty
            size="sm"
            title="Workspace admin access is required"
            description="Only workspace owners and admins can manage product configuration and credentials."
          />
        </LayerCard>
      </div>
    );
  }
  if (view === 'integrations') {
    return (
      <Navigate
        to="/w/$workspaceSlug/sites/$id/$view"
        params={{ workspaceSlug, id, view: 'overview' }}
        hash={connectModalHash(null)}
        replace
      />
    );
  }
  // Direct-URL guard: the nav only offers Inbox when the workspace
  // entitlement is on; a bookmark or stale tab must not open it otherwise.
  return (
    <div className={`arcops-site-workspace arcops-site-workspace-${view}`}>
      {view === 'search-console' && (
        <header className="arcops-kumo-section-header">
          <Tabs
            className="arcops-kumo-section-tabs"
            listClassName="arcops-kumo-section-tab-list"
            indicatorClassName="arcops-kumo-section-tab-indicator"
            variant="underline"
            size="sm"
            value={organicSearchProvider}
            tabs={SITE_ORGANIC_SEARCH_PROVIDERS}
            onValueChange={(provider) => {
              void navigate({
                to: '/w/$workspaceSlug/sites/$id/$view',
                params: { workspaceSlug, id, view },
                search: siteWorkspaceSearch(range, view, provider as SiteOrganicSearchProvider),
                replace: true,
              });
            }}
          />
          <AnalyticsRangePicker
            range={range}
            onChange={(nextRange) => {
              void navigate({
                to: '/w/$workspaceSlug/sites/$id/$view',
                params: { workspaceSlug, id, view },
                search: siteWorkspaceSearch(nextRange, view, organicSearchProvider),
              });
            }}
          />
        </header>
      )}
      <div className={`arcops-site-view arcops-site-view-${view}`}>
        {isSiteEvidenceView(view) && view !== 'search-console' && (
          <div className="arcops-evidence-toolbar">
            <AnalyticsRangePicker
              range={range}
              onChange={(nextRange) => {
                void navigate({
                  to: '/w/$workspaceSlug/sites/$id/$view',
                  params: { workspaceSlug, id, view },
                  search: siteWorkspaceSearch(nextRange, view, organicSearchProvider),
                });
              }}
            />
          </div>
        )}
        <Suspense
          fallback={
            <SiteViewRouteLoading view={view} organicSearchProvider={organicSearchProvider} />
          }
        >
          {view === 'overview' && <OverviewView workspaceId={workspaceId} siteId={siteId} />}
          {view === 'reports' && (
            <ReportsView
              workspaceId={workspaceId}
              siteId={siteId}
              range={range}
              provider={organicSearchProvider}
              canManageWorkspace={canManageWorkspace}
              onProviderChange={(nextProvider) => {
                void navigate({
                  to: '/w/$workspaceSlug/sites/$id/$view',
                  params: { workspaceSlug, id, view },
                  search: siteWorkspaceSearch(range, view, nextProvider),
                  replace: true,
                });
              }}
              onRangeChange={(nextRange) => {
                void navigate({
                  to: '/w/$workspaceSlug/sites/$id/$view',
                  params: { workspaceSlug, id, view },
                  search: siteWorkspaceSearch(nextRange, view, organicSearchProvider),
                });
              }}
            />
          )}
          {view === 'context' && (
            <ContextView
              workspaceSlug={workspaceSlug}
              workspaceId={workspaceId}
              siteId={siteId}
              canManageWorkspace={canManageWorkspace}
              initialNodeId={search.context}
              onSelectedNodeChange={selectContextNode}
            />
          )}
          {view === 'inbox' && <InboxView key={siteId} workspaceId={workspaceId} siteId={siteId} />}
          {view === 'social' && (
            <SocialView key={siteId} workspaceId={workspaceId} siteId={siteId} />
          )}
          {view === 'analytics' && (
            <AnalyticsView
              workspaceId={workspaceId}
              siteId={siteId}
              range={range}
              onOpenConnections={openConnections}
            />
          )}
          {view === 'traffic' && (
            <TrafficDashboard
              workspaceId={workspaceId}
              siteId={siteId}
              range={range}
              onOpenConnections={openConnections}
            />
          )}
          {view === 'search-console' && (
            <GscView
              workspaceId={workspaceId}
              siteId={siteId}
              range={range}
              provider={organicSearchProvider}
              canManageWorkspace={canManageWorkspace}
            />
          )}
          {view === 'campaigns' && (
            <CampaignsView workspaceId={workspaceId} siteId={siteId} range={range} />
          )}
          {view === 'revenue' && (
            <RevenueDashboard workspaceId={workspaceId} siteId={siteId} range={range} />
          )}
          {view === 'funnels' && (
            <FunnelsDashboard workspaceId={workspaceId} siteId={siteId} range={range} />
          )}
          {view === 'settings' && (
            <V1SettingsView
              siteId={siteId}
              workspaceId={workspaceId}
              canManage={canManageWorkspace}
              billingReturnState={search.billing}
            />
          )}
        </Suspense>
      </div>
    </div>
  );
}

function SectionLoading({ label }: { label: string }) {
  return (
    <LayerCard
      className="dashboard-panel arcops-dashboard-panel section-skeleton"
      render={<section />}
      aria-label={label}
      aria-busy="true"
    >
      <div className="skeleton skeleton-title" />
      <div className="skeleton skeleton-row" />
      <div className="skeleton skeleton-row skeleton-row-short" />
    </LayerCard>
  );
}

const SITE_DASHBOARD_LOADING_SHAPES: Partial<
  Record<
    SiteView,
    {
      title: string;
      metrics: number;
      panels: number;
      toolbar?: boolean;
    }
  >
> = {
  traffic: { title: 'Acquisition', metrics: 4, panels: 2 },
  analytics: { title: 'Monitor', metrics: 6, panels: 4 },
  funnels: { title: 'Funnels', metrics: 4, panels: 2, toolbar: true },
  revenue: { title: 'Revenue', metrics: 6, panels: 7 },
  campaigns: { title: 'Campaigns', metrics: 4, panels: 2, toolbar: true },
};

function SiteViewRouteLoading({
  view,
  organicSearchProvider,
}: {
  view: SiteView;
  organicSearchProvider?: SiteOrganicSearchProvider;
}) {
  if (view === 'social') return <WorkspaceSocialSkeleton />;
  if (view === 'inbox') {
    return (
      <div className="arcops-inbox-view">
        <WorkspaceInboxSkeleton />
      </div>
    );
  }
  if (view === 'overview' || view === 'reports') return <WorkspaceReportsSkeleton />;
  if (view === 'search-console') {
    return <OrganicSearchLoading provider={organicSearchProvider} />;
  }
  const shape = SITE_DASHBOARD_LOADING_SHAPES[view];
  if (!shape) return <SectionLoading label={`Loading ${view}…`} />;
  return (
    <DashboardLoading
      title={shape.title}
      metrics={shape.metrics}
      panels={shape.panels}
      showHeader={false}
      toolbar={shape.toolbar}
    />
  );
}
