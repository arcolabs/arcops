import { createFileRoute, Navigate } from '@tanstack/react-router';

import { SiteIntegrationsOverview } from '@/ui/site-dashboard/settings-views';
import { useWorkspace } from '@/ui/use-session';

export const Route = createFileRoute('/_app/w/$workspaceSlug/sites/$id/integrations/')({
  validateSearch: (search: Record<string, unknown>) => ({
    provider: typeof search.provider === 'string' ? search.provider : undefined,
  }),
  component: SiteIntegrationsLanding,
});

function SiteIntegrationsLanding() {
  const { workspaceSlug, id } = Route.useParams();
  const siteId = Number(id);
  const workspace = useWorkspace(true);

  if (!Number.isInteger(siteId) || siteId <= 0) {
    return (
      <Navigate
        to="/w/$workspaceSlug/sites/$id/$view"
        params={{ workspaceSlug, id, view: 'overview' }}
        replace
      />
    );
  }
  if (workspace.status !== 'ready')
    return <div className="state">Loading product integrations…</div>;
  if (workspace.workspace.role !== 'owner' && workspace.workspace.role !== 'admin') {
    return (
      <div className="arcops-kumo-content">
        <div className="state">Workspace admin access is required to manage integrations.</div>
      </div>
    );
  }

  return (
    <div className="arcops-site-workspace">
      <div className="arcops-site-view arcops-site-view-integrations">
        <SiteIntegrationsOverview workspaceId={workspace.workspace.id} siteId={siteId} />
      </div>
    </div>
  );
}
