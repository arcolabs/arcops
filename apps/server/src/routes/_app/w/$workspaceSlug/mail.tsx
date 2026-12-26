import { createFileRoute, Navigate } from '@tanstack/react-router';
import {
  inboxChannelParam,
  inboxFocusParam,
  inboxStatusParam,
  positiveIntParam,
} from '@/ui/site-dashboard/inbox-params';
import { useWorkspace } from '@/ui/use-session';
import { useWorkspaceRoute } from '@/ui/workspace-route';

export const Route = createFileRoute('/_app/w/$workspaceSlug/mail')({
  validateSearch: (search: Record<string, unknown>) => ({
    site: positiveIntParam(search.site),
    channel: inboxChannelParam(search.channel),
    status: inboxStatusParam(search.status),
    mailThread: positiveIntParam(search.mailThread ?? search.thread),
    draft: positiveIntParam(search.draft),
    focus: inboxFocusParam(search.focus),
  }),
  component: WorkspaceMailRedirectPage,
});

function WorkspaceMailRedirectPage() {
  const { workspaceSlug } = Route.useParams();
  const search = Route.useSearch();
  const workspace = useWorkspace(true);
  const route = useWorkspaceRoute();
  if (workspace.status !== 'ready') return null;
  const resolvedSite =
    search.site ?? (route.activeSiteId && route.activeSiteId > 0 ? route.activeSiteId : undefined);
  return (
    <Navigate
      to="/w/$workspaceSlug/inbox"
      params={{ workspaceSlug }}
      search={{
        site: resolvedSite,
        channel: search.channel,
        status: search.status,
        mailThread: search.mailThread,
        draft: search.draft,
        focus: search.focus,
      }}
      replace
    />
  );
}
