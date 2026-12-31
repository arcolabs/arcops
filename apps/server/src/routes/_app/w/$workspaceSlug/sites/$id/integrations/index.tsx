import { createFileRoute, Navigate } from '@tanstack/react-router';

import {
  pickOAuthCallbackSearch,
  resolveLegacySiteIntegrationRedirect,
} from '@/ui/site-dashboard/connect-modal-state';

export const Route = createFileRoute('/_app/w/$workspaceSlug/sites/$id/integrations/')({
  validateSearch: (search: Record<string, unknown>) => ({
    provider: typeof search.provider === 'string' ? search.provider : undefined,
    ...pickOAuthCallbackSearch(search),
  }),
  component: SiteIntegrationsRedirect,
});

function SiteIntegrationsRedirect() {
  const { workspaceSlug, id } = Route.useParams();
  const search = Route.useSearch();
  const siteId = Number(id);

  if (!Number.isInteger(siteId) || siteId <= 0) {
    return <Navigate to="/w/$workspaceSlug/overview" params={{ workspaceSlug }} replace />;
  }

  const oauthSearch = pickOAuthCallbackSearch(search);
  const redirect = resolveLegacySiteIntegrationRedirect(search.provider);

  if (redirect.kind === 'workspace-notifications') {
    return (
      <Navigate
        to="/w/$workspaceSlug/settings/$section"
        params={{ workspaceSlug, section: 'integrations' }}
        replace
      />
    );
  }

  if (redirect.kind === 'keep-email') {
    return (
      <Navigate
        to="/w/$workspaceSlug/sites/$id/integrations/$integration"
        params={{ workspaceSlug, id, integration: 'email' }}
        search={{ route: undefined, ...oauthSearch }}
        replace
      />
    );
  }

  return (
    <Navigate
      to="/w/$workspaceSlug/sites/$id/$view"
      params={{ workspaceSlug, id, view: redirect.view }}
      search={Object.keys(oauthSearch).length > 0 ? oauthSearch : undefined}
      hash={redirect.hash}
      replace
    />
  );
}
