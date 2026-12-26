import { createFileRoute, Navigate } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';

import { useWorkspace } from '@/ui/use-session';
import { isWorkspaceSettingsSection } from '@/ui/workspace-settings-nav';
import { sitesQueryOptions } from '@/ui/query-options';
import { V1SettingsView } from '@/ui/site-dashboard/v1-settings-view';

type WorkspaceSettingsSearch = {
  site?: number;
  billing?: 'success' | 'canceled';
  billingPreview?: 'subscribed';
  actor?: string;
  action?: string;
  from?: string;
  to?: string;
};

function validateWorkspaceSettingsSearch(search: Record<string, unknown>): WorkspaceSettingsSearch {
  const siteCandidate = Number(search.site);
  const site = Number.isInteger(siteCandidate) && siteCandidate > 0 ? siteCandidate : undefined;
  const billing =
    search.billing === 'success' || search.billing === 'canceled' ? search.billing : undefined;
  const billingPreview =
    search.billingPreview === 'subscribed' ? ('subscribed' as const) : undefined;
  const stringValue = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
  return {
    site,
    billing,
    billingPreview,
    actor: stringValue(search.actor),
    action: stringValue(search.action),
    from: stringValue(search.from),
    to: stringValue(search.to),
  };
}

export const Route = createFileRoute('/_app/w/$workspaceSlug/settings/$section')({
  validateSearch: validateWorkspaceSettingsSearch,
  component: WorkspaceSettingsSection,
});

function WorkspaceSettingsSection() {
  const { workspaceSlug, section } = Route.useParams();
  const search = Route.useSearch();
  const workspace = useWorkspace(true);
  const sites = useQuery({
    ...sitesQueryOptions(workspace.status === 'ready' ? workspace.workspace.id : '', false),
    enabled: workspace.status === 'ready',
  });

  if (!isWorkspaceSettingsSection(section)) {
    return (
      <Navigate
        to="/w/$workspaceSlug/settings/$section"
        params={{ workspaceSlug, section: 'general' }}
        replace
      />
    );
  }
  if (workspace.status !== 'ready') {
    return <div className="state">Loading workspace settings…</div>;
  }

  const canManage = workspace.workspace.role === 'owner' || workspace.workspace.role === 'admin';
  const selectedSite =
    sites.data?.sites.find((site) => site.id === search.site) ?? sites.data?.sites[0];

  const initialTab =
    section === 'integrations'
      ? 'connections'
      : section === 'billing'
        ? 'billing'
        : section === 'members'
          ? 'workspace-members'
          : 'workspace-general';

  return (
    <V1SettingsView
      workspaceId={workspace.workspace.id}
      siteId={selectedSite?.id ?? 0}
      canManage={canManage}
      initialTab={initialTab}
      billingReturnState={search.billing}
    />
  );
}
