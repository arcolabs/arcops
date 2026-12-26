import { createFileRoute, Navigate, Outlet, useRouterState } from '@tanstack/react-router';

import {
  analyticsRangeFromSearch,
  analyticsRangeToSearch,
  validateAnalyticsRangeSearch,
} from '@/ui/analytics-range';
import { canonicalSiteView } from '@/ui/site-navigation';

export const Route = createFileRoute('/_app/w/$workspaceSlug/sites/$id')({
  component: SiteLayout,
});

function SiteLayout() {
  const { workspaceSlug, id } = Route.useParams();
  const location = useRouterState({ select: (state) => state.location });
  const pathname = location.pathname;
  const legacySearch = location.search as Record<string, unknown>;
  const legacyViewParam = legacySearch.view;
  const range = analyticsRangeFromSearch(validateAnalyticsRangeSearch(legacySearch));
  const legacyView = canonicalSiteView(
    typeof legacyViewParam === 'string' ? legacyViewParam : undefined,
  );
  if (
    pathname === `/w/${workspaceSlug}/sites/${id}` ||
    pathname === `/w/${workspaceSlug}/sites/${id}/`
  ) {
    return (
      <Navigate
        to="/w/$workspaceSlug/sites/$id/$view"
        params={{ workspaceSlug, id, view: legacyView }}
        search={analyticsRangeToSearch(range)}
        replace
      />
    );
  }

  return (
    <div className="arcops-site-route">
      <Outlet />
    </div>
  );
}
