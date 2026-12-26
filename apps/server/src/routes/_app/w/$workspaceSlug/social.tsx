import { createFileRoute } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { sitesQueryOptions } from '@/ui/query-options';
import { SocialView } from '@/ui/site-dashboard/social-view';
import { positiveIntParam } from '@/ui/site-dashboard/inbox-params';
import { useWorkspace } from '@/ui/use-session';
import { useWorkspaceRoute } from '@/ui/workspace-route';

export const Route = createFileRoute('/_app/w/$workspaceSlug/social')({
  validateSearch: (search: Record<string, unknown>) => ({
    site: positiveIntParam(search.site),
  }),
  component: WorkspaceSocialPage,
});

function WorkspaceSocialPage() {
  const search = Route.useSearch();
  const workspace = useWorkspace(true);
  const route = useWorkspaceRoute();
  const workspaceId = workspace.status === 'ready' ? workspace.workspace.id : '';
  const sitesQuery = useQuery({
    ...sitesQueryOptions(workspaceId, false),
    enabled: Boolean(workspaceId),
  });
  if (workspace.status !== 'ready') return null;
  const fallbackSiteId = sitesQuery.data?.sites?.[0]?.id ?? 0;
  const resolvedSiteId =
    search.site ??
    (route.activeSiteId && route.activeSiteId > 0 ? route.activeSiteId : fallbackSiteId);
  return <SocialView workspaceId={workspaceId} siteId={resolvedSiteId} />;
}
