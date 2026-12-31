import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { useEffect, useRef } from 'react';
import { type AnalyticsRangeSearch, validateAnalyticsRangeSearch } from '@/ui/analytics-range';
import {
  pickOAuthCallbackSearch,
  type OAuthCallbackSearch,
} from '@/ui/site-dashboard/connect-modal-state';
import { positiveIntParam } from '@/ui/site-dashboard/inbox-params';
import { OverviewView } from '@/ui/site-dashboard/overview-view';
import {
  parseOverviewSort,
  parseOverviewTab,
  type PortfolioIssueTab,
  type PortfolioSortMode,
} from '@/ui/site-dashboard/overview-view-state';
import { useWorkspace } from '@/ui/use-session';

type OverviewBillingIntent = 'starter' | 'pro' | 'starter_v2' | 'growth_v2' | 'studio_v2';

type OverviewSearch = AnalyticsRangeSearch &
  OAuthCallbackSearch & {
    tab?: PortfolioIssueTab;
    sort?: PortfolioSortMode;
    site?: number;
    issue?: number;
    approval?: number;
    provider?: 'bing';
    billing?: OverviewBillingIntent;
  };

export const Route = createFileRoute('/_app/w/$workspaceSlug/overview')({
  validateSearch: (search: Record<string, unknown>): OverviewSearch => ({
    ...validateAnalyticsRangeSearch(search),
    ...pickOAuthCallbackSearch(search),
    tab: parseOverviewTab(search.tab),
    sort: parseOverviewSort(search.sort),
    site: positiveIntParam(search.site),
    issue: positiveIntParam(search.issue),
    approval: positiveIntParam(search.approval),
    provider: search.provider === 'bing' ? ('bing' as const) : undefined,
    billing:
      search.billing === 'starter' ||
      search.billing === 'pro' ||
      search.billing === 'starter_v2' ||
      search.billing === 'growth_v2' ||
      search.billing === 'studio_v2'
        ? search.billing
        : undefined,
  }),
  component: WorkspaceOverviewPage,
});

function WorkspaceOverviewPage() {
  const { workspaceSlug } = Route.useParams();
  const search = Route.useSearch();
  const navigate = useNavigate();
  const workspace = useWorkspace(true);
  const openedBillingIntentRef = useRef(false);

  useEffect(() => {
    if (workspace.status !== 'ready' || !search.billing || openedBillingIntentRef.current) return;
    openedBillingIntentRef.current = true;
    if (typeof window !== 'undefined' && window.location.hash !== '#upgrade') {
      window.location.hash = '#upgrade';
    }
  }, [search.billing, workspace.status]);

  if (workspace.status !== 'ready') return null;

  const updateSearch = (patch: {
    tab?: PortfolioIssueTab;
    sort?: PortfolioSortMode;
    site?: number;
    issue?: number;
    approval?: number;
  }) => {
    void navigate({
      to: '/w/$workspaceSlug/overview',
      params: { workspaceSlug },
      search: ((prev: Record<string, unknown>) => ({
        ...prev,
        ...patch,
      })) as never,
      replace: true,
    });
  };

  return (
    <OverviewView
      workspaceId={workspace.workspace.id}
      workspaceSlug={workspace.workspace.slug}
      tab={search.tab}
      sort={search.sort}
      siteFilter={search.site}
      selectedIssueId={search.issue}
      selectedApprovalDraftId={search.approval}
      onTabChange={(nextTab) =>
        updateSearch({ tab: nextTab === 'attention' ? undefined : nextTab })
      }
      onSortChange={(nextSort) =>
        updateSearch({ sort: nextSort === 'scale' ? undefined : nextSort })
      }
      onSiteFilterChange={(nextSiteId) => updateSearch({ site: nextSiteId })}
      onSelectIssue={(nextIssueId) => updateSearch({ issue: nextIssueId })}
      onSelectApproval={(nextDraftId) => updateSearch({ approval: nextDraftId })}
    />
  );
}
