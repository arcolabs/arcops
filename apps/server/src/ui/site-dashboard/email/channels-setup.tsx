import { useNavigate } from '@tanstack/react-router';
import type { BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { SiCloudflare, SiResend } from 'react-icons/si';

import { DashboardError } from '@/ui/dashboard';
import { IntegrationStatus } from '@/ui/integration-status';
import { useWorkspaceRoute } from '@/ui/workspace-route';
import {
  type EmailChannel,
  type EmailConnection,
  type EmailDirection,
  type EffectiveEmailRouting,
} from '@/ui/query-options';

import { EmailChannelPanel } from './channel-panel';
import { emailConnectionAccountLabel } from '../multi-workspace-oauth-state';
import type { EmailIntegrationView } from '../integrations/email-panel';

export function EmailChannelsSetup({
  workspaceId,
  siteId,
  siteDomain,
  connections,
  channels,
  effectiveRouting,
  connectionsPending,
  channelsPending,
  error,
  view,
  onViewChange,
}: {
  workspaceId: string;
  siteId: number;
  siteDomain: string;
  connections: EmailConnection[];
  channels: EmailChannel[];
  effectiveRouting: EffectiveEmailRouting[];
  connectionsPending: boolean;
  channelsPending: boolean;
  error: Error | null;
  view: EmailIntegrationView;
  onViewChange: (view: EmailIntegrationView) => void;
}) {
  const navigate = useNavigate();
  const route = useWorkspaceRoute();
  const activeConnections = connections.filter((connection) => connection.status === 'active');
  if (connectionsPending || channelsPending) {
    return <div className="state arcops-email-channel-state">Loading email channels…</div>;
  }
  if (error) {
    return (
      <div className="arcops-email-channel-state">
        <DashboardError title="Email channels are unavailable" error={error} />
        <Button
          variant="secondary"
          type="button"
          onClick={() => {
            if (route.onOpenConnectAppsModal) {
              route.onOpenConnectAppsModal();
            } else {
              void navigate({ to: route.path('/settings/integrations') });
            }
          }}
        >
          Open workspace integrations
        </Button>
      </div>
    );
  }
  const openWorkspaceIntegrations = () => {
    if (route.onOpenConnectAppsModal) {
      route.onOpenConnectAppsModal();
      return;
    }
    void navigate({
      to: route.path('/settings/integrations/email'),
    });
  };
  const routeFor = (direction: EmailDirection): EffectiveEmailRouting =>
    effectiveRouting.find((route) => route.direction === direction) ?? {
      direction,
      provider: null,
      source: 'none',
      status: 'unconfigured',
      address: `support@${siteDomain}`,
      last_activity_at: null,
      health: { status: null, checked_at: null, error: null },
    };

  if (view !== 'overview') {
    return (
      <EmailChannelPanel
        key={view}
        workspaceId={workspaceId}
        siteId={siteId}
        siteDomain={siteDomain}
        direction={view}
        connections={connections}
        channel={channels.find((item) => item.direction === view) ?? null}
      />
    );
  }

  return (
    <div className="arcops-email-channels">
      <div className="arcops-email-routing-list">
        {(['send', 'receive'] as const).map((direction) => {
          const channel = channels.find((item) => item.direction === direction) ?? null;
          const route = routeFor(direction);
          const existingConnection = channel
            ? connections.find((connection) => connection.connection_uid === channel.connection_uid)
            : null;
          const setupPending = Boolean(channel && !['active', 'disabled'].includes(channel.status));
          const badge = effectiveRoutingBadge(route, setupPending);
          const canEdit = Boolean(activeConnections.length > 0 || existingConnection);
          const actionLabel =
            route.source === 'none' ? 'Configure' : setupPending ? 'Continue setup' : 'Review';
          return (
            <section
              className="arcops-email-routing-row"
              key={direction}
              aria-labelledby={`email-route-${direction}`}
            >
              <div className="arcops-email-routing-direction">
                <span>{direction === 'send' ? 'Sending' : 'Receiving'}</span>
                <strong id={`email-route-${direction}`}>{route.address}</strong>
              </div>
              <div className="arcops-email-routing-provider">
                <strong>
                  {effectiveRoutingLabel(route)}
                  {existingConnection
                    ? ` · ${emailConnectionAccountLabel(existingConnection)}`
                    : ''}
                </strong>
                <span>{effectiveRoutingDescription(route, setupPending)}</span>
              </div>
              <div className="arcops-email-routing-activity">
                <span>Last activity</span>
                <strong>
                  {route.last_activity_at
                    ? new Date(route.last_activity_at).toLocaleString()
                    : 'No activity recorded'}
                </strong>
              </div>
              <div className="arcops-email-routing-actions">
                <IntegrationStatus variant={badge.variant} label={badge.label} />
                <Button
                  variant="secondary"
                  type="button"
                  onClick={() => (canEdit ? onViewChange(direction) : openWorkspaceIntegrations())}
                >
                  {canEdit ? actionLabel : 'Connect provider'}
                </Button>
              </div>
            </section>
          );
        })}
      </div>
      <EmailProviderReadiness
        connections={connections}
        onOpenWorkspace={openWorkspaceIntegrations}
      />
    </div>
  );
}

function EmailProviderReadiness({
  connections,
  onOpenWorkspace,
}: {
  connections: EmailConnection[];
  onOpenWorkspace: () => void;
}) {
  return (
    <section
      className="arcops-email-provider-readiness"
      aria-labelledby="email-provider-readiness-heading"
    >
      <header>
        <div>
          <h3 id="email-provider-readiness-heading">Available providers</h3>
          <p>Provider authorization belongs to the Workspace and can be reused by both routes.</p>
        </div>
        <Button variant="secondary" type="button" onClick={onOpenWorkspace}>
          Workspace integrations
        </Button>
      </header>
      <div className="arcops-email-provider-readiness-list">
        {(['resend', 'cloudflare_email'] as const).flatMap((provider) => {
          const providerConnections = connections.filter(
            (connection) =>
              connection.provider === provider && connection.status !== 'disconnected',
          );
          if (providerConnections.length === 0) {
            return [
              <div className="arcops-email-provider-readiness-row" key={provider}>
                <span className="arcops-email-provider-readiness-icon">
                  {provider === 'resend' ? (
                    <SiResend className="arcops-brand-mark-resend" aria-hidden="true" />
                  ) : (
                    <SiCloudflare className="arcops-brand-mark-cloudflare" aria-hidden="true" />
                  )}
                </span>
                <div>
                  <strong>{provider === 'resend' ? 'Resend' : 'Cloudflare Email'}</strong>
                  <span>No Workspace authorization</span>
                </div>
                <IntegrationStatus variant="neutral" label="Not connected" />
              </div>,
            ];
          }
          return providerConnections.map((connection) => {
            const connected = connection.status === 'active';
            return (
              <div className="arcops-email-provider-readiness-row" key={connection.connection_uid}>
                <span className="arcops-email-provider-readiness-icon">
                  {provider === 'resend' ? (
                    <SiResend className="arcops-brand-mark-resend" aria-hidden="true" />
                  ) : (
                    <SiCloudflare className="arcops-brand-mark-cloudflare" aria-hidden="true" />
                  )}
                </span>
                <div>
                  <strong>{provider === 'resend' ? 'Resend' : 'Cloudflare Email'}</strong>
                  <span>{emailConnectionAccountLabel(connection)}</span>
                </div>
                <IntegrationStatus
                  variant={connected ? 'success' : 'warning'}
                  label={connected ? 'Connected' : 'Reconnect required'}
                />
              </div>
            );
          });
        })}
      </div>
    </section>
  );
}

function effectiveRoutingLabel(route: EffectiveEmailRouting): string {
  if (route.source === 'legacy_cloudflare_worker') return 'Cloudflare Email Routing';
  if (route.provider === 'resend') return 'Resend';
  if (route.provider === 'cloudflare_email') return 'Cloudflare Email';
  return 'Not configured';
}

function effectiveRoutingDescription(route: EffectiveEmailRouting, setupPending: boolean): string {
  if (setupPending) return 'A channel draft is waiting for review.';
  if (route.source === 'v2') return 'Managed through the workspace connection.';
  if (route.source === 'legacy_integration')
    return 'Existing product integration; available for migration.';
  if (route.source === 'legacy_cloudflare_worker')
    return 'Existing inbound route observed from delivered mail.';
  if (route.source === 'legacy_cloudflare_fallback')
    return 'Existing product-owned Cloudflare credentials; migrate to a workspace connection when ready.';
  return 'Connect a provider at Workspace level, then configure this route.';
}

export function effectiveRoutingBadge(
  route: EffectiveEmailRouting,
  setupPending: boolean,
): { variant: BadgeVariant; label: string } {
  if (route.status === 'attention') return { variant: 'error', label: 'Attention required' };
  if (setupPending && route.status === 'unconfigured')
    return { variant: 'warning', label: 'Setup pending' };
  if (route.status === 'active') return { variant: 'success', label: 'Active' };
  if (route.status === 'observed') return { variant: 'success', label: 'Active' };
  return { variant: 'neutral', label: 'Not configured' };
}
