import { createFileRoute, Navigate } from '@tanstack/react-router';

import { IntegrationBreadcrumb } from '@/ui/integration-breadcrumb';
import {
  EmailIntegrationsSettings,
  GscIntegrationsSettings,
  GithubWorkspaceConnections,
  StripeWorkspaceConnections,
  WorkspaceProviderReadback,
} from '@/ui/workspace-settings';
import {
  normalizeWorkspaceConnectionProvider,
  workspaceConnectionProviderLabel,
} from '@/ui/workspace-integration-nav';
import { useWorkspace } from '@/ui/use-session';
import { connectModalHash, pickOAuthCallbackSearch } from '@/ui/site-dashboard/connect-modal-state';
import { EventDeliverySettings } from '@/ui/event-delivery-settings';

export const Route = createFileRoute('/_app/w/$workspaceSlug/settings/integrations/$provider')({
  validateSearch: (search: Record<string, unknown>) => pickOAuthCallbackSearch(search),
  component: WorkspaceIntegrationProviderPage,
});

function WorkspaceIntegrationProviderPage() {
  const { workspaceSlug, provider } = Route.useParams();
  const oauthSearch = pickOAuthCallbackSearch(Route.useSearch());
  const workspace = useWorkspace(true);
  const selected = normalizeWorkspaceConnectionProvider(provider);
  const stripeCompatibility = provider === 'stripe';
  const emailCompatibility = provider === 'email';

  if (selected && provider !== selected) {
    return (
      <Navigate
        to="/w/$workspaceSlug/settings/integrations/$provider"
        params={{ workspaceSlug, provider: selected }}
        replace
      />
    );
  }
  if (!selected && !stripeCompatibility && !emailCompatibility) {
    if (provider === 'notifications') {
      return (
        <Navigate
          to="/w/$workspaceSlug/settings/$section"
          params={{ workspaceSlug, section: 'integrations' }}
          replace
        />
      );
    }
    return (
      <Navigate
        to="/w/$workspaceSlug/analytics"
        params={{ workspaceSlug }}
        search={Object.keys(oauthSearch).length > 0 ? oauthSearch : undefined}
        hash={connectModalHash(provider)}
        replace
      />
    );
  }
  if (workspace.status !== 'ready') {
    return <div className="state">Loading workspace integration…</div>;
  }

  const { id: workspaceId, role } = workspace.workspace;
  const deliveryTransport =
    selected === 'webhook' || selected === 'lark' || selected === 'slack' ? selected : null;
  const currentLabel = selected
    ? workspaceConnectionProviderLabel(selected)
    : emailCompatibility
      ? 'Email'
      : 'Stripe';
  return (
    <div className="arcops-workspace-connection-detail-route">
      <IntegrationBreadcrumb
        parentLabel="Integrations"
        parentHref={`/w/${workspaceSlug}/settings/integrations`}
        currentLabel={currentLabel}
      />
      <div className="arcops-workspace-integration-content arcops-connection-provider-page">
        {emailCompatibility && (
          <EmailIntegrationsSettings workspaceId={workspaceId} currentRole={role} />
        )}
        {selected === 'google-search-console' && (
          <GscIntegrationsSettings workspaceId={workspaceId} currentRole={role} />
        )}
        {selected === 'bing-webmaster' && (
          <WorkspaceProviderReadback workspaceId={workspaceId} currentRole={role} provider="bing" />
        )}
        {selected === 'yandex-webmaster' && (
          <WorkspaceProviderReadback
            workspaceId={workspaceId}
            currentRole={role}
            provider="yandex"
          />
        )}
        {selected === 'github' && (
          <GithubWorkspaceConnections workspaceId={workspaceId} currentRole={role} />
        )}
        {deliveryTransport && (
          <EventDeliverySettings
            workspaceId={workspaceId}
            currentRole={role}
            transport={deliveryTransport}
          />
        )}
        {stripeCompatibility && (
          <StripeWorkspaceConnections workspaceId={workspaceId} currentRole={role} />
        )}
      </div>
    </div>
  );
}
