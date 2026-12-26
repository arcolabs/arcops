import { createFileRoute } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';
import { sitesQueryOptions } from '@/ui/query-options';
import { InboxView } from '@/ui/site-dashboard/inbox-view';
import {
  inboxChannelParam,
  inboxFocusParam,
  inboxStatusParam,
  positiveIntParam,
} from '@/ui/site-dashboard/inbox-params';
import { useWorkspace } from '@/ui/use-session';
import { useWorkspaceRoute } from '@/ui/workspace-route';

export const Route = createFileRoute('/_app/w/$workspaceSlug/inbox')({
  validateSearch: (search: Record<string, unknown>) => ({
    site: positiveIntParam(search.site),
    channel: inboxChannelParam(search.channel),
    status: inboxStatusParam(search.status),
    mailThread: positiveIntParam(search.mailThread ?? search.thread),
    draft: positiveIntParam(search.draft),
    focus: inboxFocusParam(search.focus),
  }),
  component: WorkspaceInboxPage,
});

function WorkspaceInboxPage() {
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
  return <InboxView workspaceId={workspaceId} siteId={resolvedSiteId} />;
}
