import { createFileRoute, Navigate, useNavigate } from '@tanstack/react-router';

import { IntegrationBreadcrumb } from '@/ui/integration-breadcrumb';
import {
  IntegrationsDashboard,
  type EmailIntegrationView,
} from '@/ui/site-dashboard/settings-views';
import {
  normalizeSiteIntegrationProvider,
  siteIntegrationProviderLabel,
} from '@/ui/site-integration-nav';
import { useWorkspace } from '@/ui/use-session';

export const Route = createFileRoute('/_app/w/$workspaceSlug/sites/$id/integrations/$integration')({
  validateSearch: (search: Record<string, unknown>) => ({
    route: search.route === 'send' || search.route === 'receive' ? search.route : undefined,
  }),
  component: SiteIntegrationDetail,
});

function SiteIntegrationDetail() {
  const { workspaceSlug, id, integration } = Route.useParams();
  const siteId = Number(id);
  const workspace = useWorkspace(true);
  const navigate = useNavigate();
  const search = Route.useSearch();
  const provider = normalizeSiteIntegrationProvider(integration);

  if (integration === 'notifications') {
    return (
      <Navigate
        to="/w/$workspaceSlug/settings/$section"
        params={{ workspaceSlug, section: 'integrations' }}
        replace
      />
    );
  }
  if (!provider) {
    return (
      <Navigate
        to="/w/$workspaceSlug/sites/$id/integrations"
        params={{ workspaceSlug, id }}
        search={{ provider: undefined }}
        replace
      />
    );
  }
  if (provider !== integration) {
    return (
      <Navigate
        to="/w/$workspaceSlug/sites/$id/integrations/$integration"
        params={{ workspaceSlug, id, integration: provider }}
        search={{ route: undefined }}
        replace
      />
    );
  }
  // One-page model: product-capability providers live as expandable rows on
  // the integrations page; their deep links redirect there with the row
  // pre-expanded. Email keeps a standalone page.
  if (provider !== 'email') {
    return (
      <Navigate
        to="/w/$workspaceSlug/sites/$id/integrations"
        params={{ workspaceSlug, id }}
        search={{ provider }}
        replace
      />
    );
  }
  if (workspace.status !== 'ready') {
    return <div className="state">Loading product connection…</div>;
  }
  if (workspace.workspace.role !== 'owner' && workspace.workspace.role !== 'admin') {
    return (
      <Navigate
        to="/w/$workspaceSlug/sites/$id/$view"
        params={{ workspaceSlug, id, view: 'integrations' }}
        search={{ period: undefined, from: undefined, to: undefined }}
        replace
      />
    );
  }

  return (
    <div className="arcops-site-workspace">
      <div className="arcops-site-view arcops-site-view-integrations">
        <div className="arcops-product-integrations-route">
          <IntegrationBreadcrumb
            parentLabel="Integrations"
            parentHref={`/w/${workspaceSlug}/sites/${id}/integrations`}
            currentLabel={siteIntegrationProviderLabel(provider)}
          />
          <IntegrationsDashboard
            workspaceId={workspace.workspace.id}
            siteId={siteId}
            provider={provider}
            emailView={
              provider === 'email' && (search.route === 'send' || search.route === 'receive')
                ? search.route
                : 'overview'
            }
            onEmailViewChange={
              provider === 'email'
                ? (nextView: EmailIntegrationView) => {
                    void navigate({
                      to: '/w/$workspaceSlug/sites/$id/integrations/$integration',
                      params: { workspaceSlug, id, integration: 'email' },
                      search: { route: nextView === 'overview' ? undefined : nextView },
                    });
                  }
                : undefined
            }
          />
        </div>
      </div>
    </div>
  );
}
