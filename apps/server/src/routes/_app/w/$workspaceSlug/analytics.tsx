import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import {
  analyticsRangeFromSearch,
  analyticsRangeToSearch,
  validateAnalyticsRangeSearch,
  type AnalyticsRange,
  type AnalyticsRangeSearch,
} from '@/ui/analytics-range';
import { sitesQueryOptions } from '@/ui/query-options';
import {
  pickOAuthCallbackSearch,
  type OAuthCallbackSearch,
} from '@/ui/site-dashboard/connect-modal-state';
import { positiveIntParam } from '@/ui/site-dashboard/inbox-params';
import { ReportsView, type AnalyticsSectionId } from '@/ui/site-dashboard/reports-view';
import type { SiteOrganicSearchProvider } from '@/ui/site-navigation';
import { useWorkspace } from '@/ui/use-session';
import { useWorkspaceRoute } from '@/ui/workspace-route';

function parseAnalyticsSection(raw: unknown): AnalyticsSectionId | undefined {
  if (
    raw === 'overview' ||
    raw === 'audit' ||
    raw === 'traffic' ||
    raw === 'search' ||
    raw === 'authority' ||
    raw === 'campaigns' ||
    raw === 'funnels' ||
    raw === 'revenue'
  ) {
    return raw;
  }
  return undefined;
}

function parseSearchProviderParam(raw: unknown): 'bing' | 'yandex' | undefined {
  if (raw === 'bing') return 'bing';
  if (raw === 'yandex') return 'yandex';
  return undefined;
}

type WorkspaceAnalyticsSearch = AnalyticsRangeSearch &
  OAuthCallbackSearch & {
    site?: number;
    section?: AnalyticsSectionId;
    provider?: 'bing' | 'yandex';
  };

export const Route = createFileRoute('/_app/w/$workspaceSlug/analytics')({
  validateSearch: (search: Record<string, unknown>): WorkspaceAnalyticsSearch => ({
    ...validateAnalyticsRangeSearch(search),
    ...pickOAuthCallbackSearch(search),
    site: positiveIntParam(search.site),
    section: parseAnalyticsSection(search.section),
    provider: parseSearchProviderParam(search.provider),
  }),
  component: WorkspaceAnalyticsPage,
});

function WorkspaceAnalyticsPage() {
  const { workspaceSlug } = Route.useParams();
  const search = Route.useSearch();
  const navigate = useNavigate();
  const workspace = useWorkspace(true);
  const route = useWorkspaceRoute();
  const workspaceId = workspace.status === 'ready' ? workspace.workspace.id : '';
  const sitesQuery = useQuery({
    ...sitesQueryOptions(workspaceId, false),
    enabled: Boolean(workspaceId),
  });
  if (workspace.status !== 'ready') return null;

  const canManageWorkspace =
    workspace.workspace.role === 'owner' || workspace.workspace.role === 'admin';
  const fallbackSiteId = sitesQuery.data?.sites?.[0]?.id ?? 0;
  const resolvedSiteId =
    search.site ??
    (route.activeSiteId && route.activeSiteId > 0 ? route.activeSiteId : fallbackSiteId);
  const range = analyticsRangeFromSearch(search);
  const searchProvider: SiteOrganicSearchProvider =
    search.provider === 'bing' ? 'bing' : search.provider === 'yandex' ? 'yandex' : 'google';

  const onSectionChange = (nextSection: AnalyticsSectionId) => {
    void navigate({
      to: '/w/$workspaceSlug/analytics',
      params: { workspaceSlug },
      search: ((prev: Record<string, unknown>) => ({
        ...prev,
        section: nextSection === 'overview' ? undefined : nextSection,
      })) as never,
      replace: true,
    });
  };

  const onRangeChange = (nextRange: AnalyticsRange) => {
    void navigate({
      to: '/w/$workspaceSlug/analytics',
      params: { workspaceSlug },
      search: ((prev: Record<string, unknown>) => ({
        ...prev,
        ...analyticsRangeToSearch(nextRange),
      })) as never,
      replace: true,
    });
  };

  const onSearchProviderChange = (nextProvider: SiteOrganicSearchProvider) => {
    void navigate({
      to: '/w/$workspaceSlug/analytics',
      params: { workspaceSlug },
      search: ((prev: Record<string, unknown>) => ({
        ...prev,
        provider: nextProvider === 'google' ? undefined : nextProvider,
      })) as never,
      replace: true,
    });
  };

  return (
    <ReportsView
      workspaceId={workspaceId}
      siteId={resolvedSiteId}
      range={range}
      section={search.section}
      provider={searchProvider}
      canManageWorkspace={canManageWorkspace}
      onSectionChange={onSectionChange}
      onProviderChange={onSearchProviderChange}
      onRangeChange={onRangeChange}
    />
  );
}
