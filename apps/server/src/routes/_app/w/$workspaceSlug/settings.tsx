import { createFileRoute, Outlet, useLocation } from '@tanstack/react-router';

import { DashboardPageHeader } from '@/ui/dashboard';
import { workspaceSettingsSection } from '@/ui/workspace-settings-nav';

export const Route = createFileRoute('/_app/w/$workspaceSlug/settings')({
  component: WorkspaceSettingsLayout,
});

function WorkspaceSettingsLayout() {
  const location = useLocation();
  const routePathname = location.pathname.replace(/^\/w\/[^/]+/, '');
  const activeSection = workspaceSettingsSection(routePathname);
  const settingsPageCopy = {
    general: {
      title: 'Workspace details',
      description: 'Manage this workspace’s name, logo, and stable URL.',
    },
    members: {
      title: 'Members',
      description: 'Manage who can access this workspace and what they can change.',
    },
    'api-keys': {
      title: 'Agent access',
      description: 'Install Arcops for your coding agent and manage its scoped credentials.',
    },
    billing: {
      title: 'Billing',
      description: 'Manage the current Product subscription.',
    },
    audit: {
      title: 'Activity',
      description:
        'Every recorded action in this workspace: what happened, who did it (person or agent), and when.',
    },
  } as const;
  const pageCopy =
    activeSection === 'integrations' || activeSection === 'billing'
      ? null
      : settingsPageCopy[activeSection];
  const connectionDetail = routePathname.startsWith('/settings/integrations/');
  if (!connectionDetail) {
    return <Outlet />;
  }

  return (
    <div className="arcops-workspace-settings-route">
      <div
        className={`arcops-kumo-content arcops-workspace-settings${activeSection === 'integrations' ? ' arcops-workspace-settings-integrations' : ''}`}
      >
        <div
          className={activeSection === 'integrations' ? 'arcops-integration-page-body' : undefined}
        >
          {pageCopy && (
            <DashboardPageHeader title={pageCopy.title} description={pageCopy.description} />
          )}
          <div className="workspace-settings-main arcops-workspace-connection-detail-main">
            <Outlet />
          </div>
        </div>
      </div>
    </div>
  );
}
