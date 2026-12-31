import { createFileRoute, Navigate, useNavigate } from '@tanstack/react-router';

import { IntegrationBreadcrumb } from '@/ui/integration-breadcrumb';
import {
  connectModalHash,
  pickOAuthCallbackSearch,
  resolveLegacySiteIntegrationRedirect,
} from '@/ui/site-dashboard/connect-modal-state';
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
    ...pickOAuthCallbackSearch(search),
  }),
  component: SiteIntegrationDetail,
});

function SiteIntegrationDetail() {
  const { workspaceSlug, id, integration } = Route.useParams();
  const siteId = Number(id);
  const workspace = useWorkspace(true);
  const navigate = useNavigate();
  const search = Route.useSearch();
  const oauthSearch = pickOAuthCallbackSearch(search);
  const provider = normalizeSiteIntegrationProvider(integration);
  const redirect = resolveLegacySiteIntegrationRedirect(provider ?? integration);

  if (redirect.kind === 'workspace-notifications') {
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
        to="/w/$workspaceSlug/overview"
        params={{ workspaceSlug }}
        search={{
          site: Number.isInteger(siteId) && siteId > 0 ? siteId : undefined,
          ...oauthSearch,
        }}
        hash={connectModalHash(null)}
        replace
      />
    );
  }
  // Connect Apps modal owns all non-email providers; redirect straight to the
  // canonical overview route so we never double-hop through legacy /sites/$id/overview.
  if (redirect.kind !== 'keep-email') {
    return (
      <Navigate
        to="/w/$workspaceSlug/overview"
        params={{ workspaceSlug }}
        search={{
          site: Number.isInteger(siteId) && siteId > 0 ? siteId : undefined,
          ...oauthSearch,
        }}
        hash={redirect.hash}
        replace
      />
    );
  }
  if (provider !== integration) {
    return (
      <Navigate
        to="/w/$workspaceSlug/sites/$id/integrations/$integration"
        params={{ workspaceSlug, id, integration: provider }}
        search={{ route: search.route, ...oauthSearch }}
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
        params={{ workspaceSlug, id, view: 'overview' }}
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
            parentHref={`/w/${workspaceSlug}/sites/${id}/overview#connect`}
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
