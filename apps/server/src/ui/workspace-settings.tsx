import { useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Navigate } from '@tanstack/react-router';
import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Button, buttonVariants } from '@cloudflare/kumo/components/button';
import { Checkbox } from '@cloudflare/kumo/components/checkbox';
import { Dialog } from '@cloudflare/kumo/components/dialog';
import { DropdownMenu } from '@cloudflare/kumo/components/dropdown';
import { Empty } from '@cloudflare/kumo/components/empty';
import { Input } from '@cloudflare/kumo/components/input';
import { LayerCard } from '@cloudflare/kumo/components/layer-card';
import { Radio } from '@cloudflare/kumo/components/radio';
import { Select } from '@cloudflare/kumo/components/select';
import { Table } from '@cloudflare/kumo/components/table';
import {
  CopyIcon as FiCopy,
  EnvelopeSimpleIcon as FiEnvelope,
  GlobeIcon as FiGlobe,
  GithubLogoIcon as FiGithub,
  KeyIcon as FiKey,
  DotsThreeVerticalIcon as FiMore,
  PlusIcon as FiPlus,
  ShieldIcon as FiShield,
  XIcon as FiX,
} from '@phosphor-icons/react';
import { BsBing } from 'react-icons/bs';
import { SiCloudflare, SiGooglesearchconsole, SiResend, SiSlack, SiStripe } from 'react-icons/si';
import { ConnectorConsentDialog, gscConsentContent } from '@/ui/connector-consent-dialog';

import { DashboardError } from '@/ui/dashboard';
import { AccountAvatar } from '@/ui/account-settings';
import { formatCount } from '@/ui/format';
import {
  apiKeysQueryOptions,
  bingWorkspaceConnectionsQueryOptions,
  emailConnectionsQueryOptions,
  eventDestinationsQueryOptions,
  gscWorkspaceConnectionsQueryOptions,
  githubWorkspaceConnectionsQueryOptions,
  integrationReadbackQueryOptions,
  legacyEmailSourcesQueryOptions,
  siteIntegrationReadbackQueryOptions,
  sitesQueryOptions,
  stripeWorkspaceConnectionsQueryOptions,
  workspaceQueryOptions,
  yandexWorkspaceConnectionsQueryOptions,
  type ApiKey,
  type EmailConnection,
  type EmailProvider,
  type EventDestinationTransport,
  type GscWorkspaceConnection,
  type GithubWorkspaceConnection,
  type IntegrationReadbackItem,
  type Workspace,
} from '@/ui/query-options';
import { apiFetch } from '@/ui/query-request';
import { isEmailV2Disabled } from '@/ui/email-integration-state';
import { useSession } from '@/ui/use-session';
import { useWorkspaceRoute } from '@/ui/workspace-route';
import {
  canRevokeApiKey,
  formatApiKeySitesLabel,
} from '@/ui/site-dashboard/runtime-permissions-state';
import {
  workspaceConnectionProviderLabel,
  type WorkspaceConnectionProvider,
} from '@/ui/workspace-integration-nav';
import { IntegrationActionLink } from '@/ui/integration-action';
import { IntegrationStatus } from '@/ui/integration-status';
import { decideConnectionsLanding } from '@/ui/workspace-connections-landing';
import { ProviderDetailHeader } from '@/ui/provider-detail';
import { emailConnectionAccountLabel } from '@/ui/site-dashboard/multi-workspace-oauth-state';
import { buildAgentInstallPrompt } from '@/lib/agent-install';
import { resolveRuntimeOrigin } from '@/ui/runtime-origin';
import { copyToClipboard } from '@/lib/clipboard';

type Scope = 'read' | 'write' | 'send' | 'agent_runtime';
type CreatedApiKey = ApiKey & { key: string };

export function WorkspaceProfileSettings({ workspace }: { workspace: Workspace }) {
  const queryClient = useQueryClient();
  const logoInputRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(workspace.name);
  const [saved, setSaved] = useState(false);
  const [logoError, setLogoError] = useState('');
  const canEdit = workspace.role === 'owner' || workspace.role === 'admin';
  const trimmedName = name.trim();
  const isDirty = trimmedName !== workspace.name;
  const updateWorkspace = useMutation({
    mutationFn: () =>
      apiFetch<{ workspace: { name: string; slug: string } }>('/api/auth/workspace', {
        method: 'PATCH',
        body: JSON.stringify({
          organizationId: workspace.id,
          name: trimmedName,
        }),
      }),
    onSuccess: async () => {
      setSaved(true);
      await queryClient.invalidateQueries({ queryKey: workspaceQueryOptions().queryKey });
    },
  });
  const uploadLogo = useMutation({
    mutationFn: async (file: File) => {
      const response = await fetch(
        `/api/auth/workspace/logo?organizationId=${encodeURIComponent(workspace.id)}`,
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': file.type },
          body: file,
        },
      );
      const body = (await response.json().catch(() => null)) as { message?: string } | null;
      if (!response.ok) {
        throw new Error(body?.message ?? `Workspace logo upload failed (${response.status}).`);
      }
      return body;
    },
    onSuccess: async () => {
      setLogoError('');
      await queryClient.invalidateQueries({ queryKey: workspaceQueryOptions().queryKey });
    },
  });

  useEffect(() => {
    setName(workspace.name);
  }, [workspace.id, workspace.name]);

  useEffect(() => {
    if (!saved) return;
    const timeout = window.setTimeout(() => setSaved(false), 2400);
    return () => window.clearTimeout(timeout);
  }, [saved]);

  return (
    <div className="settings-dashboard arcops-workspace-general">
      <LayerCard className="settings-surface arcops-workspace-card" render={<section />}>
        <div className="settings-surface-head">
          <AccountAvatar
            image={workspace.logo}
            initials={workspace.name.slice(0, 1).toUpperCase()}
            className="workspace-profile-mark"
          />
          <div>
            <h2>Workspace profile</h2>
            <p>This name appears in workspace selectors and member invitations.</p>
          </div>
          {canEdit && (
            <div className="workspace-logo-action">
              <input
                ref={logoInputRef}
                className="visually-hidden"
                type="file"
                accept="image/png,image/jpeg,image/webp"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.currentTarget.value = '';
                  setLogoError('');
                  if (!file) return;
                  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
                    setLogoError('Use a PNG, JPEG, or WebP image.');
                    return;
                  }
                  if (file.size > 1024 * 1024) {
                    setLogoError('Workspace logos must be no larger than 1 MB.');
                    return;
                  }
                  uploadLogo.mutate(file);
                }}
              />
              <Button
                variant="secondary"
                type="button"
                loading={uploadLogo.isPending}
                disabled={uploadLogo.isPending}
                onClick={() => logoInputRef.current?.click()}
              >
                Change logo
              </Button>
            </div>
          )}
        </div>
        {(logoError || uploadLogo.isError) && (
          <div className="form-error workspace-logo-error" role="alert">
            {logoError ||
              (uploadLogo.error instanceof Error
                ? uploadLogo.error.message
                : 'Workspace logo upload failed.')}
          </div>
        )}

        <form
          className="workspace-profile-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (canEdit && isDirty && trimmedName) updateWorkspace.mutate();
          }}
        >
          <div className="settings-field arcops-workspace-name-field">
            <Input
              id="workspace-name"
              label="Workspace name"
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setSaved(false);
                updateWorkspace.reset();
              }}
              maxLength={100}
              disabled={!canEdit || updateWorkspace.isPending}
            />
            <p>The recognizable name shown throughout Arcops.</p>
          </div>

          <div className="settings-field settings-field-static">
            <span className="settings-field-label">Workspace slug</span>
            <code>{workspace.slug}</code>
            <p>A stable identifier used by integrations and links.</p>
          </div>

          {updateWorkspace.isError && (
            <div className="form-error" role="alert">
              {updateWorkspace.error.message}
            </div>
          )}
          {!canEdit && (
            <div className="settings-permission-note">
              Only workspace owners and admins can change the workspace name.
            </div>
          )}

          <div className="workspace-profile-actions">
            <span className="settings-save-status" role="status">
              {saved ? 'Changes saved' : ''}
            </span>
            <Button
              variant="primary"
              type="submit"
              loading={updateWorkspace.isPending}
              disabled={!canEdit || !trimmedName || !isDirty || updateWorkspace.isPending}
            >
              Save changes
            </Button>
          </div>
        </form>
      </LayerCard>
    </div>
  );
}

export type WorkspaceIntegrationCategory =
  | 'email'
  | 'organic-search'
  | 'source-control'
  | 'product-analytics'
  | 'revenue'
  | 'event-delivery';

type WorkspaceConnectionDefinition = {
  section: WorkspaceIntegrationCategory;
  provider: WorkspaceConnectionProvider;
  readbackProvider: IntegrationReadbackItem['provider'] | 'event_delivery';
  deliveryTransport?: EventDestinationTransport;
  title: string;
  description: string;
  icon: React.ReactNode;
};

const WORKSPACE_CONNECTION_CATALOG: WorkspaceConnectionDefinition[] = [
  {
    section: 'organic-search',
    provider: 'google-search-console',
    readbackProvider: 'google_gsc',
    title: workspaceConnectionProviderLabel('google-search-console'),
    description: 'Search analytics properties',
    icon: <SiGooglesearchconsole className="arcops-brand-mark-google" aria-hidden="true" />,
  },
  {
    section: 'organic-search',
    provider: 'bing-webmaster',
    readbackProvider: 'bing_webmaster',
    title: workspaceConnectionProviderLabel('bing-webmaster'),
    description: 'Search data and URL submission',
    icon: <BsBing className="arcops-brand-mark-bing" aria-hidden="true" />,
  },
  {
    section: 'organic-search',
    provider: 'yandex-webmaster',
    readbackProvider: 'yandex_webmaster',
    title: workspaceConnectionProviderLabel('yandex-webmaster'),
    description: 'Search queries, SQI, and recrawl requests',
    icon: (
      <img
        src="/brand/providers/yandex.svg"
        alt=""
        className="arcops-brand-image"
        width={18}
        height={18}
      />
    ),
  },
  {
    section: 'source-control',
    provider: 'github',
    readbackProvider: 'github',
    title: workspaceConnectionProviderLabel('github'),
    description: 'Repository authorization and product source bindings',
    icon: <FiGithub aria-hidden="true" />,
  },
  {
    section: 'email',
    provider: 'email',
    readbackProvider: 'email',
    title: workspaceConnectionProviderLabel('email'),
    description: 'Product email sending and receiving',
    icon: <FiEnvelope aria-hidden="true" />,
  },
  {
    section: 'event-delivery',
    provider: 'webhook',
    readbackProvider: 'event_delivery',
    deliveryTransport: 'webhook',
    title: workspaceConnectionProviderLabel('webhook'),
    description: 'Signed event envelopes for custom systems',
    icon: <FiGlobe className="arcops-brand-mark-webhook" aria-hidden="true" />,
  },
  {
    section: 'event-delivery',
    provider: 'lark',
    readbackProvider: 'event_delivery',
    deliveryTransport: 'lark',
    title: workspaceConnectionProviderLabel('lark'),
    description: 'Operational cards delivered to Lark groups',
    icon: <img className="arcops-brand-image" src="/brands/lark.png" alt="" aria-hidden="true" />,
  },
  {
    section: 'event-delivery',
    provider: 'slack',
    readbackProvider: 'event_delivery',
    deliveryTransport: 'slack',
    title: workspaceConnectionProviderLabel('slack'),
    description: 'Operational messages delivered to Slack channels',
    icon: <SiSlack className="arcops-brand-mark-slack" aria-hidden="true" />,
  },
];

function readbackGrantBadge(
  items: IntegrationReadbackItem[],
  pending: boolean,
  failed: boolean,
): { variant: BadgeVariant; label: string } {
  if (pending) return { variant: 'neutral', label: 'Checking…' };
  if (failed) return { variant: 'error', label: 'Unavailable' };
  if (items.some((item) => item.grant_status === 'active')) {
    return items.some((item) => item.health.status === 'fail')
      ? { variant: 'error', label: 'Attention required' }
      : { variant: 'success', label: 'Connected' };
  }
  if (items.some((item) => item.grant_status === 'reconnect_required')) {
    return { variant: 'warning', label: 'Reconnect required' };
  }
  if (items.some((item) => item.grant_status === 'pending_oauth')) {
    return { variant: 'warning', label: 'Connecting' };
  }
  if (
    items.some((item) =>
      ['error', 'disconnecting', 'revocation_failed'].includes(item.grant_status),
    )
  ) {
    return { variant: 'error', label: 'Attention required' };
  }
  return { variant: 'neutral', label: 'Not connected' };
}

function readbackBindingLabel(
  items: IntegrationReadbackItem[],
  pending: boolean,
  failed: boolean,
): string {
  if (pending) return 'Checking…';
  if (failed) return 'Unavailable';
  const statuses = items.map((item) => item.binding_status);
  if (statuses.includes('error')) return 'Needs attention';
  if (statuses.some((status) => ['draft', 'provisioning', 'pending'].includes(status)))
    return 'Setup pending';
  if (statuses.length > 0 && statuses.every((status) => status === 'active')) return 'Active';
  if (statuses.includes('active')) return 'Partial';
  if (statuses.length > 0 && statuses.every((status) => status === 'disabled')) return 'Disabled';
  return 'Not configured';
}

function readbackRuntimeBadge(
  items: IntegrationReadbackItem[],
  pending: boolean,
  failed: boolean,
): { variant: BadgeVariant; label: string } {
  if (pending) return { variant: 'neutral', label: 'Checking…' };
  if (failed) return { variant: 'error', label: 'Unavailable' };
  if (items.some((item) => item.health.status === 'fail'))
    return { variant: 'error', label: 'Health failed' };
  if (items.some((item) => item.effective_route.status === 'attention'))
    return { variant: 'warning', label: 'Needs attention' };
  if (items.some((item) => item.sync_freshness.status === 'stale'))
    return { variant: 'warning', label: 'Sync stale' };
  if (items.some((item) => item.effective_route.status === 'active'))
    return { variant: 'success', label: 'Active' };
  if (items.some((item) => item.effective_route.status === 'observed'))
    return { variant: 'success', label: 'Active' };
  return { variant: 'neutral', label: 'No active route' };
}

function readbackNeedsAttention(items: IntegrationReadbackItem[]): boolean {
  return items.some(
    (item) =>
      item.health.status === 'fail' ||
      item.sync_freshness.status === 'stale' ||
      item.effective_route.status === 'attention' ||
      item.binding_status === 'error' ||
      ['reconnect_required', 'error', 'disconnecting', 'revocation_failed'].includes(
        item.grant_status,
      ),
  );
}

export function WorkspaceConnectionsLanding({
  workspaceId,
  currentRole,
}: {
  workspaceId: string;
  currentRole: string;
}) {
  const route = useWorkspaceRoute();
  const canManage = currentRole === 'owner' || currentRole === 'admin';
  const integrations = useQuery({
    ...integrationReadbackQueryOptions(workspaceId),
    enabled: Boolean(workspaceId),
  });
  const readbackItems = integrations.data?.items ?? [];
  // Connected-accounts ledger: one row per grant provider, Zeabur-style.
  // Nothing is added from here — connecting is a product-surface journey.
  const rows = useMemo(
    () =>
      WORKSPACE_CONNECTION_CATALOG.filter(
        (definition) => definition.readbackProvider !== 'event_delivery',
      ).map((definition) => {
        const items = readbackItems.filter((item) => item.provider === definition.readbackProvider);
        return {
          ...definition,
          grant: readbackGrantBadge(items, integrations.isPending, integrations.isError),
          binding: readbackBindingLabel(items, integrations.isPending, integrations.isError),
          runtime: readbackRuntimeBadge(items, integrations.isPending, integrations.isError),
          configured: items.some((item) => item.grant_status === 'active'),
          attention: readbackNeedsAttention(items),
        };
      }),
    [readbackItems, integrations.isPending, integrations.isError],
  );
  // The hub is a router, not a content page: one healthy account lands on its
  // provider page, the ledger only appears with >=2 accounts or attention.
  // Decided once per mount from the first settled fetch: later refetches must
  // never yank the URL out from under a reader. An inbound search string
  // (OAuth return params) also pins the ledger so nothing gets squashed.
  const [inboundSearch] = useState(
    () => typeof window !== 'undefined' && window.location.search.length > 1,
  );
  const [frozen, setFrozen] = useState<{
    redirect: WorkspaceConnectionProvider | null;
    settled: boolean;
  } | null>(null);
  useEffect(() => {
    if (frozen || integrations.isPending || integrations.isError) return;
    const decision = decideConnectionsLanding({
      pending: false,
      error: false,
      connections: rows,
    });
    setFrozen({
      redirect: decision.kind === 'redirect' && !inboundSearch ? decision.provider : null,
      settled: true,
    });
  }, [frozen, inboundSearch, integrations.isPending, integrations.isError, rows]);
  const sites = useQuery({
    ...sitesQueryOptions(workspaceId, false),
    enabled: Boolean(workspaceId),
  });

  if (frozen?.redirect) {
    return <Navigate to={route.path(`/settings/integrations/${frozen.redirect}`)} replace />;
  }

  const connectedRows = rows.filter((row) => row.configured || row.attention);
  const attentionCount = rows.filter((row) => row.attention).length;
  const showLedger = frozen?.settled && (connectedRows.length > 0 || attentionCount > 0);
  const showEmpty = frozen?.settled && !showLedger;
  const productList = sites.data?.sites ?? [];
  return (
    <div className="settings-dashboard arcops-workspace-integrations arcops-site-integration-overview">
      {!canManage && (
        <div className="arcops-integration-doctor-summary" role="status">
          <strong>Read-only access</strong>
          <span>
            Only workspace owners and admins can manage provider authorization or credentials.
          </span>
        </div>
      )}
      {integrations.isError && (
        <div className="dashboard-diagnostic" role="status">
          <strong>Some connection facts are incomplete.</strong>
          <span>{integrations.error.message}</span>
        </div>
      )}
      {attentionCount > 0 && !integrations.isError && (
        <div className="dashboard-diagnostic" role="status">
          <strong>
            {attentionCount} connection{attentionCount === 1 ? '' : 's'} need attention.
          </strong>
          <span>Review the affected account before changing product bindings.</span>
        </div>
      )}

      {showEmpty && (
        <section className="arcops-site-integration-section" aria-label="Connect a provider">
          <header className="arcops-site-integration-section-heading">
            <h2>No connected accounts yet</h2>
          </header>
          <div className="arcops-integration-rows">
            <div className="arcops-connections-empty">
              <p>
                Provider accounts are connected from a product&rsquo;s Integrations page, where the
                capability is actually used.
              </p>
              {sites.isPending ? (
                <span className="skeleton arcops-integration-rows-skeleton-row" />
              ) : productList.length === 0 ? (
                <Link
                  className={buttonVariants({ variant: 'secondary', size: 'sm' })}
                  to={route.path('/sites')}
                >
                  Create your first Product
                </Link>
              ) : productList.length === 1 ? (
                <Link
                  className={buttonVariants({ variant: 'secondary', size: 'sm' })}
                  to={route.path(`/sites/${productList[0].id}/integrations`)}
                >
                  Open {productList[0].name} Integrations
                </Link>
              ) : (
                <ul className="arcops-connections-empty-sites">
                  {productList.map((site) => (
                    <li key={site.id}>
                      <Link to={route.path(`/sites/${site.id}/integrations`)}>{site.name}</Link>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </section>
      )}

      {showLedger && (
        <section className="arcops-site-integration-section" aria-label="Connected accounts">
          <header className="arcops-site-integration-section-heading">
            <h2>Connected accounts</h2>
          </header>
          <p className="arcops-integration-scope">
            Provider accounts shared across this workspace. Manage the account itself here; connect
            or change a product&rsquo;s binding from its Integrations page.
          </p>
          {integrations.isPending ? (
            <div className="arcops-integration-rows" aria-busy="true">
              <span className="skeleton arcops-integration-rows-skeleton-row" />
              <span className="skeleton arcops-integration-rows-skeleton-row" />
            </div>
          ) : (
            <div className="arcops-integration-rows">
              {connectedRows.map((row) => (
                <Link
                  className="arcops-integration-row"
                  data-attention={row.attention || undefined}
                  key={`${row.readbackProvider}-${row.title}`}
                  to={route.path(`/settings/integrations/${row.provider}`)}
                >
                  <span className="arcops-integration-row-icon" aria-hidden="true">
                    {row.icon}
                  </span>
                  <span className="arcops-integration-row-main">
                    <strong>{row.title}</strong>
                    <span>
                      {row.grant.label} · Binding {row.binding.toLowerCase()}
                    </span>
                  </span>
                  {row.attention ? (
                    <IntegrationStatus variant="warning" label="Needs attention" />
                  ) : (
                    <IntegrationStatus variant={row.runtime.variant} label={row.runtime.label} />
                  )}
                </Link>
              ))}
            </div>
          )}
        </section>
      )}

      {!frozen && !integrations.isError && (
        <section className="arcops-site-integration-section" aria-label="Connected accounts">
          <header className="arcops-site-integration-section-heading">
            <h2>Connected accounts</h2>
          </header>
          <div className="arcops-integration-rows" aria-busy="true">
            <span className="skeleton arcops-integration-rows-skeleton-row" />
            <span className="skeleton arcops-integration-rows-skeleton-row" />
          </div>
        </section>
      )}
    </div>
  );
}

export function WorkspaceDestinationsSettings({
  workspaceId,
  currentRole,
}: {
  workspaceId: string;
  currentRole: string;
}) {
  const route = useWorkspaceRoute();
  const canManage = currentRole === 'owner' || currentRole === 'admin';
  const eventDestinations = useQuery({
    ...eventDestinationsQueryOptions(workspaceId),
    enabled: Boolean(workspaceId),
  });
  const rows = WORKSPACE_CONNECTION_CATALOG.filter(
    (definition) => definition.readbackProvider === 'event_delivery',
  ).map((definition) => {
    const endpoints =
      eventDestinations.data?.endpoints.filter(
        (endpoint) => endpoint.transport === definition.deliveryTransport,
      ) ?? [];
    const active = endpoints.filter((endpoint) => endpoint.status === 'active');
    const attention = endpoints.some(
      (endpoint) => endpoint.status === 'auto_disabled' || endpoint.consecutive_failures > 0,
    );
    return {
      ...definition,
      status: eventDestinations.isPending
        ? ({ variant: 'neutral', label: 'Checking…' } as const)
        : attention
          ? ({ variant: 'warning', label: 'Needs attention' } as const)
          : active.length > 0
            ? ({ variant: 'success', label: `${active.length} active` } as const)
            : ({ variant: 'neutral', label: 'Not configured' } as const),
      scope: endpoints.some((endpoint) => endpoint.site_filter == null)
        ? 'All products'
        : endpoints.length > 0
          ? 'Filtered products'
          : 'Not configured',
      attention,
    };
  });
  return (
    <div className="settings-dashboard arcops-workspace-integrations arcops-site-integration-overview">
      <p className="arcops-integration-scope">
        Signed operational events delivered to external systems, shared across this workspace.
      </p>
      {!canManage && (
        <div className="arcops-integration-doctor-summary" role="status">
          <strong>Read-only access</strong>
          <span>Only workspace owners and admins can change event destinations.</span>
        </div>
      )}
      {eventDestinations.isError && (
        <div className="dashboard-diagnostic" role="status">
          <strong>Destination facts are incomplete.</strong>
          <span>{eventDestinations.error.message}</span>
        </div>
      )}

      <section className="arcops-site-integration-section" aria-label="Event destinations">
        <header className="arcops-site-integration-section-heading">
          <h2>Event destinations</h2>
        </header>
        {eventDestinations.isPending ? (
          <div className="arcops-integration-rows" aria-busy="true">
            <span className="skeleton arcops-integration-rows-skeleton-row" />
            <span className="skeleton arcops-integration-rows-skeleton-row" />
          </div>
        ) : (
          <div className="arcops-integration-rows">
            {rows.map((row) => (
              <Link
                className="arcops-integration-row"
                data-attention={row.attention || undefined}
                key={`${row.deliveryTransport}-${row.title}`}
                to={route.path(`/settings/integrations/${row.provider}`)}
              >
                <span className="arcops-integration-row-icon" aria-hidden="true">
                  {row.icon}
                </span>
                <span className="arcops-integration-row-main">
                  <strong>{row.title}</strong>
                  <span>
                    {row.description} · {row.scope}
                  </span>
                </span>
                <IntegrationStatus variant={row.status.variant} label={row.status.label} />
              </Link>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function useWorkspaceProductReadbacks(workspaceId: string) {
  const sites = useQuery({
    ...sitesQueryOptions(workspaceId, false),
    enabled: Boolean(workspaceId),
  });
  const activeSites = sites.data?.sites.filter((site) => !site.archived_at) ?? [];
  const readbacks = useQueries({
    queries: activeSites.map((site) => siteIntegrationReadbackQueryOptions(workspaceId, site.id)),
  });
  return { sites, activeSites, readbacks };
}

function capabilityItemStatus(
  item: IntegrationReadbackItem | undefined,
  pending: boolean,
  failed: boolean,
): { variant: BadgeVariant; label: string } {
  if (pending) return { variant: 'neutral', label: 'Checking…' };
  if (failed) return { variant: 'error', label: 'Unavailable' };
  if (!item || item.effective_route.source === 'none')
    return { variant: 'neutral', label: 'Not configured' };
  if (readbackNeedsAttention(item ? [item] : []))
    return { variant: 'error', label: 'Needs attention' };
  if (item.sync_freshness.status === 'stale') return { variant: 'warning', label: 'Sync stale' };
  if (item.effective_route.status === 'observed') return { variant: 'success', label: 'Active' };
  return { variant: 'success', label: 'Active' };
}

function capabilityRuntimeStatus(
  items: IntegrationReadbackItem[],
  pending: boolean,
  failed: boolean,
): { variant: BadgeVariant; label: string } {
  if (pending) return { variant: 'neutral', label: 'Checking…' };
  if (failed) return { variant: 'error', label: 'Unavailable' };
  if (!items.some((item) => item.effective_route.source !== 'none'))
    return { variant: 'neutral', label: 'Not configured' };
  if (items.some((item) => readbackNeedsAttention([item])))
    return { variant: 'error', label: 'Needs attention' };
  if (items.some((item) => item.sync_freshness.status === 'stale'))
    return { variant: 'warning', label: 'Sync stale' };
  return { variant: 'success', label: 'Active' };
}

export function OrganicSearchIntegrationsSettings({
  workspaceId,
  currentRole,
}: {
  workspaceId: string;
  currentRole: string;
}) {
  const route = useWorkspaceRoute();
  const workspaceReadback = useQuery({
    ...integrationReadbackQueryOptions(workspaceId),
    enabled: Boolean(workspaceId),
  });
  const { sites, activeSites, readbacks } = useWorkspaceProductReadbacks(workspaceId);
  const productRows = activeSites.map((site, index) => {
    const query = readbacks[index];
    const items =
      query?.data?.items.filter(
        (item) =>
          item.provider === 'google_gsc' ||
          item.provider === 'bing_webmaster' ||
          item.provider === 'yandex_webmaster',
      ) ?? [];
    const googleItems = items.filter((item) => item.provider === 'google_gsc');
    const bingItems = items.filter((item) => item.provider === 'bing_webmaster');
    const yandexItems = items.filter((item) => item.provider === 'yandex_webmaster');
    return {
      site,
      items,
      googleItems,
      bingItems,
      yandexItems,
      pending: Boolean(query?.isPending),
      failed: Boolean(query?.isError),
    };
  });
  const workspaceItems = workspaceReadback.data?.items ?? [];
  const connectedProviders = ['google_gsc', 'bing_webmaster', 'yandex_webmaster'].filter(
    (provider) =>
      workspaceItems.some((item) => item.provider === provider && item.grant_status === 'active'),
  ).length;
  const coveragePending =
    sites.isPending || workspaceReadback.isPending || readbacks.some((query) => query.isPending);
  const coverageFailed =
    sites.isError || workspaceReadback.isError || readbacks.some((query) => query.isError);
  const metric = (value: number) => (coveragePending || coverageFailed ? '—' : String(value));
  const googleBindings = productRows.filter((row) =>
    row.googleItems.some((item) => item.effective_route.source !== 'none'),
  ).length;
  const bingBindings = productRows.filter((row) =>
    row.bingItems.some((item) => item.effective_route.source !== 'none'),
  ).length;
  const yandexBindings = productRows.filter((row) =>
    row.yandexItems.some((item) => item.effective_route.source !== 'none'),
  ).length;
  const coveredProducts = productRows.filter((row) =>
    row.items.some((item) => item.effective_route.source !== 'none'),
  ).length;
  const needsAttention = productRows.filter((row) =>
    row.items.some(
      (item) => item.effective_route.source !== 'none' && readbackNeedsAttention([item]),
    ),
  ).length;

  return (
    <div className="settings-dashboard arcops-capability-page">
      <dl className="arcops-integration-overview-summary">
        <div>
          <dt>Connected providers</dt>
          <dd>
            {workspaceReadback.isPending || workspaceReadback.isError
              ? '—'
              : `${connectedProviders} / 3`}
          </dd>
        </div>
        <div>
          <dt>Products covered</dt>
          <dd>
            {coveragePending || coverageFailed ? '—' : `${coveredProducts} / ${activeSites.length}`}
          </dd>
        </div>
        <div>
          <dt>Provider bindings</dt>
          <dd>{metric(googleBindings + bingBindings + yandexBindings)}</dd>
        </div>
        <div>
          <dt>Needs attention</dt>
          <dd>{metric(needsAttention)}</dd>
        </div>
      </dl>

      <div className="arcops-capability-provider-list">
        <GscIntegrationsSettings workspaceId={workspaceId} currentRole={currentRole} />
        <WorkspaceProviderReadback
          workspaceId={workspaceId}
          currentRole={currentRole}
          provider="bing"
        />
        <WorkspaceProviderReadback
          workspaceId={workspaceId}
          currentRole={currentRole}
          provider="yandex"
        />
      </div>

      <LayerCard className="arcops-integration-inventory" render={<section />}>
        <header className="arcops-integration-inventory-head">
          <div>
            <h2>Product coverage</h2>
            <p>Search properties, site bindings, and sync state for each product.</p>
          </div>
        </header>
        {(sites.isError || readbacks.some((query) => query.isError)) && (
          <div className="dashboard-diagnostic" role="status">
            <strong>Some search bindings are unavailable.</strong>
            <span>Retry after the provider connection is available.</span>
          </div>
        )}
        {!sites.isPending && activeSites.length === 0 && (
          <div className="state settings-empty">
            <FiGlobe aria-hidden="true" />
            <div>
              <strong>No active products</strong>
              <span>Add a product before binding a search property.</span>
            </div>
          </div>
        )}
        {activeSites.length > 0 && (
          <div className="arcops-integration-inventory-table arcops-organic-coverage-table">
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head>Product</Table.Head>
                  <Table.Head>Google Search Console</Table.Head>
                  <Table.Head>Bing Webmaster Tools</Table.Head>
                  <Table.Head>Yandex Webmaster</Table.Head>
                  <Table.Head>
                    <span className="visually-hidden">Action</span>
                  </Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {productRows.map((row) => {
                  const google = capabilityRuntimeStatus(row.googleItems, row.pending, row.failed);
                  const bing = capabilityRuntimeStatus(row.bingItems, row.pending, row.failed);
                  const yandex = capabilityRuntimeStatus(row.yandexItems, row.pending, row.failed);
                  const configured = row.items.some(
                    (item) => item.effective_route.source !== 'none',
                  );
                  return (
                    <Table.Row key={row.site.id}>
                      <Table.Cell>
                        <div className="arcops-email-product-name">
                          <strong>{row.site.name}</strong>
                          <small>{row.site.domain}</small>
                        </div>
                      </Table.Cell>
                      <Table.Cell>
                        <IntegrationStatus variant={google.variant} label={google.label} />
                      </Table.Cell>
                      <Table.Cell>
                        <IntegrationStatus variant={bing.variant} label={bing.label} />
                      </Table.Cell>
                      <Table.Cell>
                        <IntegrationStatus variant={yandex.variant} label={yandex.label} />
                      </Table.Cell>
                      <Table.Cell>
                        <IntegrationActionLink
                          href={route.path(`/sites/${row.site.id}/integrations`)}
                          label={configured ? 'Review' : 'Configure'}
                        />
                      </Table.Cell>
                    </Table.Row>
                  );
                })}
              </Table.Body>
            </Table>
          </div>
        )}
      </LayerCard>
      <div className="arcops-email-scope-note">
        Disconnecting a workspace grant disables dependent product bindings but keeps historical
        search data in Arcops.
      </div>
    </div>
  );
}

export function RevenueIntegrationsSettings({ workspaceId }: { workspaceId: string }) {
  const route = useWorkspaceRoute();
  const { sites, activeSites, readbacks } = useWorkspaceProductReadbacks(workspaceId);
  const productRows = activeSites.map((site, index) => {
    const query = readbacks[index];
    const item = query?.data?.items.find((candidate) => candidate.provider === 'stripe');
    return { site, item, pending: Boolean(query?.isPending), failed: Boolean(query?.isError) };
  });
  const coveragePending = sites.isPending || readbacks.some((query) => query.isPending);
  const coverageFailed = sites.isError || readbacks.some((query) => query.isError);
  const metric = (value: number) => (coveragePending || coverageFailed ? '—' : String(value));
  const activeRoutes = productRows.filter((row) =>
    ['active', 'observed'].includes(row.item?.effective_route.status ?? ''),
  ).length;
  const needsAttention = productRows.filter(
    (row) => row.item && readbackNeedsAttention([row.item]),
  ).length;
  const configuredProducts = productRows.filter(
    (row) =>
      row.site.has_stripe ||
      row.item?.binding_status === 'active' ||
      ['active', 'observed'].includes(row.item?.effective_route.status ?? ''),
  ).length;

  return (
    <div className="settings-dashboard arcops-capability-page">
      <dl className="arcops-integration-overview-summary">
        <div>
          <dt>Providers in use</dt>
          <dd>{coveragePending || coverageFailed ? '—' : configuredProducts > 0 ? '1' : '0'}</dd>
        </div>
        <div>
          <dt>Products covered</dt>
          <dd>
            {coveragePending || coverageFailed
              ? '—'
              : `${configuredProducts} / ${activeSites.length}`}
          </dd>
        </div>
        <div>
          <dt>Active routes</dt>
          <dd>{metric(activeRoutes)}</dd>
        </div>
        <div>
          <dt>Needs attention</dt>
          <dd>{metric(needsAttention)}</dd>
        </div>
      </dl>

      <LayerCard className="arcops-integration-inventory" render={<section />}>
        <header className="arcops-integration-inventory-head">
          <div>
            <h2>Provider coverage</h2>
            <p>
              Payment sources currently contributing normalized revenue facts across this workspace.
            </p>
          </div>
        </header>
        <div className="arcops-integration-inventory-table arcops-revenue-provider-table">
          <Table>
            <Table.Header>
              <Table.Row>
                <Table.Head>Provider</Table.Head>
                <Table.Head>Products configured</Table.Head>
                <Table.Head>Active routes</Table.Head>
                <Table.Head>Runtime status</Table.Head>
                <Table.Head>
                  <span className="visually-hidden">Action</span>
                </Table.Head>
              </Table.Row>
            </Table.Header>
            <Table.Body>
              <Table.Row>
                <Table.Cell>
                  <div className="arcops-integration-provider-cell">
                    <span className="arcops-integration-brand-logo">
                      <SiStripe className="arcops-brand-mark-stripe" aria-hidden="true" />
                    </span>
                    <div>
                      <strong>Stripe</strong>
                      <small>Payments, subscriptions, refunds, and disputes</small>
                    </div>
                  </div>
                </Table.Cell>
                <Table.Cell>
                  {coveragePending || coverageFailed
                    ? '—'
                    : `${configuredProducts} / ${activeSites.length}`}
                </Table.Cell>
                <Table.Cell>{metric(activeRoutes)}</Table.Cell>
                <Table.Cell>
                  <IntegrationStatus
                    variant={
                      coverageFailed
                        ? 'error'
                        : needsAttention > 0
                          ? 'warning'
                          : configuredProducts > 0
                            ? 'success'
                            : 'neutral'
                    }
                    label={
                      coveragePending
                        ? 'Checking…'
                        : coverageFailed
                          ? 'Unavailable'
                          : needsAttention > 0
                            ? 'Needs attention'
                            : configuredProducts > 0
                              ? 'Active'
                              : 'Not configured'
                    }
                  />
                </Table.Cell>
                <Table.Cell>
                  <IntegrationActionLink href={route.path('/sites')} label="Manage products" />
                </Table.Cell>
              </Table.Row>
            </Table.Body>
          </Table>
        </div>
      </LayerCard>

      <LayerCard className="arcops-integration-inventory" render={<section />}>
        <header className="arcops-integration-inventory-head">
          <div>
            <h2>Product coverage</h2>
            <p>
              Payment sources and effective revenue routes for each product. Credentials and
              webhooks stay on the product integration page.
            </p>
          </div>
        </header>
        {(sites.isError || readbacks.some((query) => query.isError)) && (
          <div className="dashboard-diagnostic" role="status">
            <strong>Some revenue bindings are unavailable.</strong>
            <span>Retry after the Stripe connection is available.</span>
          </div>
        )}
        {!sites.isPending && activeSites.length === 0 && (
          <div className="state settings-empty">
            <FiGlobe aria-hidden="true" />
            <div>
              <strong>No active products</strong>
              <span>Add a product before configuring a payment provider.</span>
            </div>
          </div>
        )}
        {activeSites.length > 0 && (
          <div className="arcops-integration-inventory-table">
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head>Product</Table.Head>
                  <Table.Head>Payment sources</Table.Head>
                  <Table.Head>Effective route</Table.Head>
                  <Table.Head>Runtime status</Table.Head>
                  <Table.Head>
                    <span className="visually-hidden">Action</span>
                  </Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {productRows.map((row) => {
                  const status = capabilityItemStatus(row.item, row.pending, row.failed);
                  const configured =
                    row.site.has_stripe ||
                    Boolean(row.item && row.item.effective_route.source !== 'none');
                  return (
                    <Table.Row key={row.site.id}>
                      <Table.Cell>
                        <div className="arcops-email-product-name">
                          <strong>{row.site.name}</strong>
                          <small>{row.site.domain}</small>
                        </div>
                      </Table.Cell>
                      <Table.Cell>
                        {row.site.has_stripe
                          ? 'Stripe'
                          : row.pending
                            ? 'Checking…'
                            : row.failed
                              ? 'Unavailable'
                              : titleCase(row.item?.binding_status ?? 'unconfigured')}
                      </Table.Cell>
                      <Table.Cell>
                        {row.site.has_stripe
                          ? 'Product credentials'
                          : row.pending
                            ? 'Checking…'
                            : row.failed
                              ? 'Unavailable'
                              : titleCase(row.item?.effective_route.source ?? 'none')}
                      </Table.Cell>
                      <Table.Cell>
                        <IntegrationStatus variant={status.variant} label={status.label} />
                      </Table.Cell>
                      <Table.Cell>
                        <IntegrationActionLink
                          href={route.path(`/sites/${row.site.id}/integrations/stripe`)}
                          label={configured ? 'Review' : 'Configure'}
                        />
                      </Table.Cell>
                    </Table.Row>
                  );
                })}
              </Table.Body>
            </Table>
          </div>
        )}
      </LayerCard>
      <div className="arcops-email-scope-note">
        Payment credentials and webhook secrets belong to each product. This Workspace page is a
        read-only portfolio view; future providers appear as additional sources rather than
        replacing Stripe.
      </div>
    </div>
  );
}

function githubWorkspaceManagementUrl(connection: GithubWorkspaceConnection): string {
  return connection.account.type === 'Organization'
    ? `https://github.com/organizations/${encodeURIComponent(connection.account.login)}/settings/installations`
    : 'https://github.com/settings/installations';
}

export function GithubWorkspaceConnections({
  workspaceId,
  currentRole,
}: {
  workspaceId: string;
  currentRole: string;
}) {
  const canManage = currentRole === 'owner' || currentRole === 'admin';
  const github = useQuery(githubWorkspaceConnectionsQueryOptions(workspaceId));
  const install = useMutation({
    mutationFn: () =>
      apiFetch<{ url: string }>('/api/github/connections/connect', {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    onSuccess: ({ url }) => window.location.assign(url),
  });
  const connections = github.data?.connections ?? [];
  const activeCount = connections.filter((connection) => connection.status === 'active').length;
  const githubStatus = github.isPending
    ? { variant: 'neutral' as const, label: 'Checking…' }
    : github.isError
      ? { variant: 'error' as const, label: 'Unavailable' }
      : activeCount > 0
        ? { variant: 'success' as const, label: `${activeCount} connected` }
        : { variant: 'neutral' as const, label: 'Not connected' };

  return (
    <div className="settings-dashboard arcops-workspace-provider-page">
      <LayerCard className="settings-surface arcops-workspace-card" render={<section />}>
        <ProviderDetailHeader
          className="settings-surface-title arcops-provider-card-head"
          icon={<FiGithub aria-hidden="true" />}
          title="GitHub"
          description="Workspace installations authorize repositories. Each product chooses its own repository and execution boundary."
          status={githubStatus}
          action={
            canManage && github.data?.app_available ? (
              <Button
                variant={activeCount > 0 ? 'secondary' : 'primary'}
                type="button"
                onClick={() => install.mutate()}
                loading={install.isPending}
              >
                {activeCount > 0 ? 'Add another GitHub account' : 'Install GitHub App'}
              </Button>
            ) : undefined
          }
        />
        {!canManage && (
          <div className="arcops-email-notice">
            Only workspace owners and admins can install or reconfigure GitHub.
          </div>
        )}
        {github.isPending && <div className="state">Reading GitHub installations…</div>}
        {github.isError && (
          <DashboardError
            title="GitHub installations are unavailable"
            error={github.error}
            onRetry={() => void github.refetch()}
          />
        )}
        {!github.isPending && !github.isError && !github.data?.app_available && (
          <div className="arcops-provider-empty">
            <strong>GitHub App configuration is missing</strong>
            <span>Configure the Arcops GitHub App before customers can install it.</span>
          </div>
        )}
        {!github.isPending &&
          !github.isError &&
          github.data?.app_available &&
          connections.length === 0 && (
            <div className="arcops-provider-empty">
              <strong>No GitHub installation connected</strong>
              <span>Install the App here, or start from a product's GitHub integration page.</span>
            </div>
          )}
        {!github.isPending && !github.isError && connections.length > 0 && (
          <div className="arcops-email-provider-list">
            {connections.map((connection) => {
              const badge = workspaceConnectionBadge(connection.status, connection.health.status);
              return (
                <article className="arcops-email-provider-row" key={connection.connection_uid}>
                  <span className="arcops-email-provider-icon">
                    <FiGithub aria-hidden="true" />
                  </span>
                  <div className="arcops-email-provider-copy">
                    <div className="arcops-email-provider-title">
                      <h3>{connection.account.login}</h3>
                      <IntegrationStatus variant={badge.variant} label={badge.label} />
                    </div>
                    <dl className="arcops-email-provider-facts">
                      <div>
                        <dt>Account</dt>
                        <dd>{connection.account.type}</dd>
                      </div>
                      <div>
                        <dt>Repository access</dt>
                        <dd>
                          {connection.repository_selection === 'all'
                            ? 'All repositories'
                            : 'Selected repositories'}
                        </dd>
                      </div>
                      <div>
                        <dt>Contents permission</dt>
                        <dd>{connection.permissions.contents ?? 'Missing'}</dd>
                      </div>
                      <div>
                        <dt>Connected</dt>
                        <dd>{new Date(connection.connected_at).toLocaleString()}</dd>
                      </div>
                    </dl>
                    {connection.health.error && (
                      <div className="arcops-integration-error" role="status">
                        {connection.health.error}
                      </div>
                    )}
                    <div className="arcops-email-provider-actions">
                      <a
                        className="arcops-integration-action-link"
                        href={githubWorkspaceManagementUrl(connection)}
                        target="_blank"
                        rel="noreferrer"
                      >
                        Manage on GitHub
                      </a>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        )}
        {install.isError && (
          <div className="arcops-integration-error" role="alert">
            {install.error.message}
          </div>
        )}
      </LayerCard>
      <div className="arcops-email-scope-note">
        Removing a repository from a GitHub installation affects every product bound to it. Product
        bindings are managed from each product&apos;s Integrations page.
      </div>
    </div>
  );
}

export function WorkspaceProviderReadback({
  workspaceId,
  currentRole,
  provider,
}: {
  workspaceId: string;
  currentRole: string;
  provider: 'bing' | 'yandex' | 'stripe';
}) {
  const queryClient = useQueryClient();
  const canManage = currentRole === 'owner' || currentRole === 'admin';
  const bing = useQuery({
    ...bingWorkspaceConnectionsQueryOptions(workspaceId),
    enabled: canManage && provider === 'bing',
  });
  const yandex = useQuery({
    ...yandexWorkspaceConnectionsQueryOptions(workspaceId),
    enabled: canManage && provider === 'yandex',
  });
  const stripe = useQuery({
    ...stripeWorkspaceConnectionsQueryOptions(workspaceId),
    enabled: canManage && provider === 'stripe',
  });
  const providerQuery = provider === 'bing' ? bing : provider === 'yandex' ? yandex : stripe;
  const connections =
    provider === 'bing'
      ? (bing.data?.connections ?? []).filter((connection) => connection.auth_mode === 'api_token')
      : provider === 'yandex'
        ? (yandex.data?.connections ?? []).filter(
            (connection) => connection.status !== 'disconnected',
          )
        : (stripe.data?.connections ?? []);
  const error = providerQuery.error;
  const [showBingToken, setShowBingToken] = useState(false);
  const [bingApiToken, setBingApiToken] = useState('');
  const saveBingToken = useMutation({
    mutationFn: () =>
      apiFetch(
        provider === 'yandex'
          ? '/api/yandex/connections/api-token'
          : '/api/bing/connections/api-token',
        {
          method: 'POST',
          body: JSON.stringify({ api_token: bingApiToken.trim() }),
        },
      ),
    onSuccess: async () => {
      setBingApiToken('');
      setShowBingToken(false);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey:
            provider === 'yandex'
              ? yandexWorkspaceConnectionsQueryOptions(workspaceId).queryKey
              : bingWorkspaceConnectionsQueryOptions(workspaceId).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: integrationReadbackQueryOptions(workspaceId).queryKey,
        }),
      ]);
    },
  });
  const closeBingToken = () => {
    if (saveBingToken.isPending) return;
    setShowBingToken(false);
    setBingApiToken('');
    saveBingToken.reset();
  };
  const title =
    provider === 'bing'
      ? 'Bing Webmaster Tools'
      : provider === 'yandex'
        ? 'Yandex Webmaster'
        : 'Stripe';
  const description =
    provider === 'bing'
      ? 'Connect an API key once, then link each product to its verified Bing site.'
      : provider === 'yandex'
        ? 'Connect a Yandex OAuth token (webmaster:hostinfo + webmaster:verify), then link verified hosts.'
        : 'Workspace account ownership is visible here; each product keeps its binding and webhook route.';
  let connectionBadge: { variant: BadgeVariant; label: string };
  if (!canManage) {
    connectionBadge = { variant: 'neutral', label: 'Restricted' };
  } else if (providerQuery.isPending) {
    connectionBadge = { variant: 'neutral', label: 'Checking…' };
  } else if (error) {
    connectionBadge = { variant: 'error', label: 'Unavailable' };
  } else if (connections.length > 0) {
    const connection = connections[0]!;
    connectionBadge = workspaceConnectionBadge(
      connection.status,
      'health' in connection ? connection.health.status : undefined,
    );
  } else {
    connectionBadge = { variant: 'neutral', label: 'Not connected' };
  }

  return (
    <div className="settings-dashboard arcops-workspace-provider-page">
      <LayerCard className="settings-surface arcops-workspace-card" render={<section />}>
        <ProviderDetailHeader
          className="settings-surface-title arcops-provider-card-head"
          icon={
            provider === 'bing' ? (
              <BsBing className="arcops-brand-mark-bing" aria-hidden="true" />
            ) : provider === 'yandex' ? (
              <img
                src="/brand/providers/yandex.svg"
                alt=""
                className="arcops-brand-image"
                width={20}
                height={20}
              />
            ) : (
              <SiStripe className="arcops-brand-mark-stripe" aria-hidden="true" />
            )
          }
          title={title}
          description={description}
          status={connectionBadge}
          action={
            (provider === 'bing' || provider === 'yandex') && canManage ? (
              <div className="dashboard-panel-actions">
                <Button
                  variant={connections.length > 0 ? 'secondary' : 'primary'}
                  type="button"
                  onClick={() => setShowBingToken(true)}
                >
                  {provider === 'yandex'
                    ? connections.length > 0
                      ? 'Add OAuth token'
                      : 'Connect OAuth token'
                    : connections.length > 0
                      ? 'Add API key'
                      : 'Connect API key'}
                </Button>
              </div>
            ) : undefined
          }
        />
        {!canManage && (
          <div className="arcops-email-notice">
            Only workspace owners and admins can inspect provider grants.
          </div>
        )}
        {canManage && providerQuery.isPending && (
          <div className="state">Reading {title} connection state…</div>
        )}
        {canManage && error && (
          <DashboardError
            title={`${title} connection is unavailable`}
            error={error}
            onRetry={() =>
              void (provider === 'bing'
                ? bing.refetch()
                : provider === 'yandex'
                  ? yandex.refetch()
                  : stripe.refetch())
            }
          />
        )}
        {canManage && !providerQuery.isPending && !error && connections.length === 0 && (
          <div className="arcops-provider-empty">
            <strong>
              {provider === 'bing'
                ? 'Bing is not connected'
                : provider === 'yandex'
                  ? 'Yandex Webmaster is not connected'
                  : `No ${title} account connected`}
            </strong>
            <span>
              {provider === 'bing'
                ? 'Add an API key to link verified sites.'
                : provider === 'yandex'
                  ? 'Add a Yandex OAuth token to link verified hosts.'
                  : 'Connect the workspace first; product-level setup becomes available afterward.'}
            </span>
          </div>
        )}
        {canManage && !providerQuery.isPending && !error && connections.length > 0 && (
          <div className="arcops-email-provider-list">
            {connections.map((connection) => {
              const isBingConnection = connection.provider === 'bing_webmaster';
              const isYandexConnection = connection.provider === 'yandex_webmaster';
              const status = workspaceConnectionBadge(
                connection.status,
                isBingConnection || isYandexConnection ? connection.health.status : undefined,
              );
              const accountLabel = isBingConnection
                ? 'Bing API key'
                : isYandexConnection
                  ? 'Yandex OAuth token'
                  : connection.account?.label || 'Stripe account';
              return (
                <article className="arcops-email-provider-row" key={connection.connection_uid}>
                  <span className="arcops-email-provider-icon">
                    {provider === 'bing' ? (
                      <BsBing className="arcops-brand-mark-bing" aria-hidden="true" />
                    ) : provider === 'yandex' ? (
                      <img
                        src="/brand/providers/yandex.svg"
                        alt=""
                        className="arcops-brand-image"
                        width={20}
                        height={20}
                      />
                    ) : (
                      <SiStripe className="arcops-brand-mark-stripe" aria-hidden="true" />
                    )}
                  </span>
                  <div className="arcops-email-provider-copy">
                    <div className="arcops-email-provider-title">
                      <h3>{accountLabel}</h3>
                      <IntegrationStatus variant={status.variant} label={status.label} />
                    </div>
                    <dl className="arcops-email-provider-facts">
                      <div>
                        <dt>Connected</dt>
                        <dd>{new Date(connection.connected_at).toLocaleString()}</dd>
                      </div>
                    </dl>
                    {(isBingConnection || isYandexConnection) && connection.health.error && (
                      <div className="arcops-integration-error" role="status">
                        {connection.health.error}
                      </div>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </LayerCard>
      {(provider === 'bing' || provider === 'yandex') && showBingToken && (
        <SettingsDialog
          title={
            provider === 'yandex'
              ? 'Connect Yandex Webmaster with an OAuth token'
              : 'Connect Bing with an API key'
          }
          onClose={closeBingToken}
        >
          <form
            className="settings-confirm"
            onSubmit={(event) => {
              event.preventDefault();
              saveBingToken.mutate();
            }}
          >
            <p>
              {provider === 'yandex'
                ? 'Generate a Yandex OAuth token with webmaster:hostinfo and webmaster:verify scopes, then paste it here.'
                : 'Create a key in Bing Webmaster Tools under Settings → API Access, then paste it here.'}
            </p>
            <Input
              id={provider === 'yandex' ? 'yandex-oauth-token' : 'bing-api-token'}
              label={
                provider === 'yandex' ? 'Yandex Webmaster OAuth token' : 'Bing Webmaster API key'
              }
              type="password"
              value={bingApiToken}
              autoComplete="off"
              passwordManagerIgnore
              placeholder={provider === 'yandex' ? 'Paste OAuth token' : 'Paste API key'}
              onChange={(event) => {
                setBingApiToken(event.target.value);
                saveBingToken.reset();
              }}
              disabled={saveBingToken.isPending}
            />
            {saveBingToken.isError && (
              <div className="form-error" role="alert">
                {saveBingToken.error.message}
              </div>
            )}
            <div className="settings-dialog-actions">
              <Button
                variant="secondary"
                type="button"
                disabled={saveBingToken.isPending}
                onClick={closeBingToken}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                type="submit"
                loading={saveBingToken.isPending}
                disabled={saveBingToken.isPending || !bingApiToken.trim()}
              >
                {provider === 'yandex' ? 'Save OAuth token' : 'Save API key'}
              </Button>
            </div>
          </form>
        </SettingsDialog>
      )}
    </div>
  );
}

export function StripeWorkspaceConnections({
  workspaceId,
  currentRole,
}: {
  workspaceId: string;
  currentRole: string;
}) {
  const queryClient = useQueryClient();
  const canManage = currentRole === 'owner' || currentRole === 'admin';
  const connections = useQuery({
    ...stripeWorkspaceConnectionsQueryOptions(workspaceId),
    enabled: Boolean(workspaceId),
  });
  const [showConnect, setShowConnect] = useState(false);
  const [apiToken, setApiToken] = useState('');
  const connect = useMutation({
    mutationFn: () =>
      apiFetch('/api/stripe/connections', {
        method: 'POST',
        body: JSON.stringify({ api_token: apiToken.trim() }),
      }),
    onSuccess: async () => {
      setApiToken('');
      setShowConnect(false);
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: stripeWorkspaceConnectionsQueryOptions(workspaceId).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: integrationReadbackQueryOptions(workspaceId).queryKey,
        }),
      ]);
    },
  });
  const activeConnections = (connections.data?.connections ?? []).filter(
    (connection) => connection.status === 'active',
  );
  const stripeStatus = connections.isPending
    ? { variant: 'neutral' as const, label: 'Checking…' }
    : connections.isError
      ? { variant: 'error' as const, label: 'Unavailable' }
      : activeConnections.length > 0
        ? { variant: 'success' as const, label: `${activeConnections.length} connected` }
        : { variant: 'neutral' as const, label: 'Not connected' };

  const closeConnect = () => {
    if (connect.isPending) return;
    setApiToken('');
    setShowConnect(false);
    connect.reset();
  };

  return (
    <div className="settings-dashboard arcops-workspace-provider-page">
      <LayerCard className="settings-surface arcops-workspace-card" render={<section />}>
        <ProviderDetailHeader
          className="settings-surface-title arcops-provider-card-head"
          icon={<SiStripe className="arcops-brand-mark-stripe" aria-hidden="true" />}
          title="Stripe"
          description="Workspace account ownership is visible here; each product keeps its binding and webhook route."
          status={stripeStatus}
          action={
            canManage ? (
              <Button
                variant={activeConnections.length > 0 ? 'secondary' : 'primary'}
                type="button"
                onClick={() => setShowConnect(true)}
              >
                {activeConnections.length > 0 ? 'Add Stripe account' : 'Connect Stripe account'}
              </Button>
            ) : undefined
          }
        />
        {!canManage && (
          <div className="arcops-email-notice">
            Only workspace owners and admins can manage Stripe accounts.
          </div>
        )}
        {connections.isPending && <div className="state">Reading Stripe account connections…</div>}
        {connections.isError && (
          <DashboardError
            title="Stripe account connections are unavailable"
            error={connections.error}
            onRetry={() => void connections.refetch()}
          />
        )}
        {!connections.isPending && !connections.isError && activeConnections.length === 0 && (
          <div className="state settings-empty">
            <SiStripe className="arcops-brand-mark-stripe" aria-hidden="true" />
            <div>
              <strong>No Workspace Stripe account</strong>
              <span>
                Connect the account used by an existing product before preparing its managed
                binding.
              </span>
            </div>
          </div>
        )}
        {activeConnections.length > 0 && (
          <div className="arcops-email-provider-list">
            {activeConnections.map((connection) => (
              <article className="arcops-email-provider-row" key={connection.connection_uid}>
                <span className="arcops-email-provider-icon">
                  <SiStripe className="arcops-brand-mark-stripe" aria-hidden="true" />
                </span>
                <div className="arcops-email-provider-copy">
                  <div className="arcops-email-provider-title">
                    <h3>{connection.account?.label || 'Stripe account'}</h3>
                    <IntegrationStatus variant="success" label="Connected" />
                  </div>
                  <p>Available for an explicit Product binding after ownership preflight.</p>
                  <dl className="arcops-email-provider-facts">
                    <div>
                      <dt>Connection</dt>
                      <dd>API token</dd>
                    </div>
                    <div>
                      <dt>Connected</dt>
                      <dd>{new Date(connection.connected_at).toLocaleString()}</dd>
                    </div>
                  </dl>
                </div>
              </article>
            ))}
          </div>
        )}
      </LayerCard>

      {showConnect && (
        <SettingsDialog title="Connect Stripe account" onClose={closeConnect}>
          <form
            className="settings-confirm"
            onSubmit={(event) => {
              event.preventDefault();
              if (apiToken.trim()) connect.mutate();
            }}
          >
            <p>
              Enter the Stripe secret key for one account. Arcops verifies the account identity
              server-side and stores the credential encrypted.
            </p>
            <Input
              id="workspace-stripe-secret-key"
              label="Stripe secret key"
              type="password"
              value={apiToken}
              autoComplete="off"
              passwordManagerIgnore
              placeholder="sk_live_…"
              onChange={(event) => {
                setApiToken(event.target.value);
                connect.reset();
              }}
              disabled={connect.isPending}
            />
            {connect.isError && (
              <div className="form-error" role="alert">
                {connect.error.message}
              </div>
            )}
            <div className="settings-dialog-actions">
              <Button
                variant="secondary"
                type="button"
                disabled={connect.isPending}
                onClick={closeConnect}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                type="submit"
                loading={connect.isPending}
                disabled={connect.isPending || !apiToken.trim()}
              >
                Connect account
              </Button>
            </div>
          </form>
        </SettingsDialog>
      )}
    </div>
  );
}

const EMAIL_PROVIDERS: Array<{
  id: EmailProvider;
  name: string;
  description: string;
  icon: React.ReactNode;
}> = [
  {
    id: 'resend',
    name: 'Resend',
    description: 'Send and receive email through a verified Resend domain.',
    icon: <SiResend className="arcops-brand-mark-resend" aria-hidden="true" />,
  },
  {
    id: 'cloudflare_email',
    name: 'Cloudflare Email',
    description: 'Use Email Sending and Email Routing on domains managed by Cloudflare DNS.',
    icon: <SiCloudflare className="arcops-brand-mark-cloudflare" aria-hidden="true" />,
  },
];

export function EmailIntegrationsSettings({
  workspaceId,
  currentRole,
}: {
  workspaceId: string;
  currentRole: string;
}) {
  const route = useWorkspaceRoute();
  const queryClient = useQueryClient();
  const canManage = currentRole === 'owner' || currentRole === 'admin';
  const connections = useQuery({
    ...emailConnectionsQueryOptions(workspaceId),
    enabled: canManage,
  });
  const sites = useQuery({
    ...sitesQueryOptions(workspaceId, false),
    enabled: Boolean(workspaceId),
  });
  const activeSites = sites.data?.sites.filter((site) => !site.archived_at) ?? [];
  const siteReadbacks = useQueries({
    queries: activeSites.map((site) => siteIntegrationReadbackQueryOptions(workspaceId, site.id)),
  });
  const [disconnectTarget, setDisconnectTarget] = useState<EmailConnection | null>(null);
  const queryKey = emailConnectionsQueryOptions(workspaceId).queryKey;
  const v2Disabled = isEmailV2Disabled(connections.error);
  const connect = useMutation({
    mutationFn: ({
      provider,
      connectionUid,
    }: {
      provider: EmailProvider;
      connectionUid?: string;
    }) =>
      apiFetch<{ url: string }>(`/api/email/connections/${provider}/connect`, {
        method: 'POST',
        body: JSON.stringify({
          return_to: route.path('/settings/integrations/email'),
          ...(connectionUid ? { connection_uid: connectionUid } : {}),
        }),
      }),
    onSuccess: ({ url }) => {
      window.location.assign(url);
    },
  });
  const health = useMutation({
    mutationFn: (connectionUid: string) =>
      apiFetch<{ connection: EmailConnection }>(
        `/api/email/connections/${encodeURIComponent(connectionUid)}/health`,
        { method: 'POST' },
      ),
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey });
    },
  });
  const disconnect = useMutation({
    mutationFn: (connectionUid: string) =>
      apiFetch<{ connection: EmailConnection }>(
        `/api/email/connections/${encodeURIComponent(connectionUid)}/disconnect`,
        { method: 'POST' },
      ),
    onSuccess: () => {
      setDisconnectTarget(null);
    },
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey });
    },
  });
  const retryCleanup = useMutation({
    mutationFn: () =>
      apiFetch<{ ok: boolean }>('/api/email/oauth-cleanups/retry', { method: 'POST' }),
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey });
    },
  });
  const [oauthResult, setOauthResult] = useState<{
    connectedProvider: EmailProvider | null;
    error: string | null;
  }>({ connectedProvider: null, error: null });
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const candidate = params.get('email_connected');
    const connectedProvider =
      candidate === 'resend' || candidate === 'cloudflare_email' ? candidate : null;
    const error = params.get('email_error');
    setOauthResult({ connectedProvider, error });
    if (!candidate && !error) return;
    params.delete('email_connected');
    params.delete('email_error');
    const search = params.toString();
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${search ? `?${search}` : ''}${window.location.hash}`,
    );
  }, []);

  const providerConnections = connections.data?.connections ?? [];
  const productRows = activeSites.map((site, index) => {
    const query = siteReadbacks[index];
    const items = query?.data?.items.filter((item) => item.provider === 'email') ?? [];
    const sending = items.find((item) => item.capability === 'email_send');
    const receiving = items.find((item) => item.capability === 'email_receive');
    const configured = [sending, receiving].filter(
      (item) => item && item.effective_route.source !== 'none',
    );
    const attention = items.some((item) => readbackNeedsAttention([item]));
    return {
      site,
      sending,
      receiving,
      configured: configured.length > 0,
      attention,
      pending: Boolean(query?.isPending),
      error: query?.isError ? query.error : null,
    };
  });
  const coveragePending = sites.isPending || siteReadbacks.some((query) => query.isPending);
  const coverageFailed = sites.isError || siteReadbacks.some((query) => query.isError);
  const connectedProviders = EMAIL_PROVIDERS.filter((provider) =>
    providerConnections.some(
      (connection) => connection.provider === provider.id && connection.status === 'active',
    ),
  ).length;
  const sendingRoutes = productRows.filter(
    (row) => row.sending && row.sending.effective_route.source !== 'none',
  ).length;
  const receivingRoutes = productRows.filter(
    (row) => row.receiving && row.receiving.effective_route.source !== 'none',
  ).length;
  const productsWithEmail = productRows.filter((row) => row.configured).length;
  const productsNeedingAttention = productRows.filter((row) => row.attention).length;
  const coverageValue = (value: number) =>
    coveragePending || coverageFailed ? '—' : String(value);

  return (
    <div className="settings-dashboard">
      <dl className="arcops-integration-overview-summary">
        <div>
          <dt>Providers</dt>
          <dd>
            {connections.isPending || connections.isError
              ? '—'
              : `${connectedProviders} / ${EMAIL_PROVIDERS.length}`}
          </dd>
        </div>
        <div>
          <dt>Products with email</dt>
          <dd>
            {coveragePending || coverageFailed
              ? '—'
              : `${productsWithEmail} / ${activeSites.length}`}
          </dd>
        </div>
        <div>
          <dt>Sending routes</dt>
          <dd>{coverageValue(sendingRoutes)}</dd>
        </div>
        <div>
          <dt>Receiving routes</dt>
          <dd>{coverageValue(receivingRoutes)}</dd>
        </div>
        <div>
          <dt>Needs attention</dt>
          <dd>{coverageValue(productsNeedingAttention)}</dd>
        </div>
      </dl>

      <LayerCard className="settings-surface arcops-workspace-card" render={<section />}>
        <div className="settings-surface-title arcops-email-connections-head">
          <div>
            <h2>Provider connections</h2>
            <p>
              Authorize providers once for this workspace, then bind sending and receiving
              independently on each product.
            </p>
          </div>
          {canManage && !v2Disabled && (
            <div className="dashboard-panel-actions">
              <Button
                variant="secondary"
                type="button"
                loading={
                  connect.isPending &&
                  connect.variables?.provider === 'cloudflare_email' &&
                  !connect.variables?.connectionUid
                }
                disabled={connect.isPending}
                onClick={() => connect.mutate({ provider: 'cloudflare_email' })}
              >
                Add Cloudflare account
              </Button>
              <Button
                variant="secondary"
                type="button"
                loading={
                  connect.isPending &&
                  connect.variables?.provider === 'resend' &&
                  !connect.variables?.connectionUid
                }
                disabled={connect.isPending}
                onClick={() => connect.mutate({ provider: 'resend' })}
              >
                Add Resend account
              </Button>
            </div>
          )}
        </div>

        {oauthResult.connectedProvider && (
          <div className="arcops-email-notice arcops-email-notice-success" role="status">
            {providerLabel(oauthResult.connectedProvider)} is connected. Configure a product channel
            from Product Integrations.
          </div>
        )}
        {oauthResult.error && (
          <div className="arcops-email-notice arcops-email-notice-error" role="alert">
            {oauthResult.error}
          </div>
        )}
        {!canManage && (
          <div className="arcops-email-notice">
            Only workspace owners and admins can manage provider authorization.
          </div>
        )}
        {canManage && v2Disabled && (
          <div className="arcops-email-notice">
            Workspace email connections are disabled during rollout. Existing product-scoped email
            credentials remain available from each product&apos;s Integrations page.
          </div>
        )}
        {canManage && connections.isPending && (
          <div className="state">Loading email providers…</div>
        )}
        {canManage && connections.isError && !v2Disabled && (
          <DashboardError
            title="Email providers are unavailable"
            error={connections.error}
            onRetry={() => void connections.refetch()}
          />
        )}
        {connections.data && (
          <div className="arcops-email-provider-list">
            {EMAIL_PROVIDERS.flatMap((provider) => {
              const providerConns = connections.data.connections.filter(
                (item) => item.provider === provider.id && item.status !== 'disconnected',
              );
              if (providerConns.length === 0) {
                const badge = connectionBadge(undefined);
                const pending =
                  connect.isPending &&
                  connect.variables?.provider === provider.id &&
                  !connect.variables?.connectionUid;
                return [
                  <article className="arcops-email-provider-row" key={provider.id}>
                    <span className="arcops-email-provider-icon">{provider.icon}</span>
                    <div className="arcops-email-provider-copy">
                      <div className="arcops-email-provider-title">
                        <h3>{provider.name}</h3>
                        <IntegrationStatus variant={badge.variant} label={badge.label} />
                      </div>
                      <p>{provider.description}</p>
                    </div>
                    <div className="arcops-email-provider-actions">
                      <Button
                        variant="primary"
                        type="button"
                        loading={pending}
                        disabled={!canManage || connect.isPending}
                        onClick={() => connect.mutate({ provider: provider.id })}
                      >
                        Connect
                      </Button>
                    </div>
                  </article>,
                ];
              }
              return providerConns.map((connection) => {
                const badge = connectionBadge(connection);
                const quota = formatProviderQuota(connection);
                const pending =
                  connect.isPending &&
                  connect.variables?.provider === provider.id &&
                  connect.variables?.connectionUid === connection.connection_uid;
                return (
                  <article className="arcops-email-provider-row" key={connection.connection_uid}>
                    <span className="arcops-email-provider-icon">{provider.icon}</span>
                    <div className="arcops-email-provider-copy">
                      <div className="arcops-email-provider-title">
                        <h3>{provider.name}</h3>
                        <IntegrationStatus variant={badge.variant} label={badge.label} />
                        {connection.auth_mode === 'api_token' && (
                          <Badge variant="neutral">Legacy token</Badge>
                        )}
                      </div>
                      <p>{provider.description}</p>
                      <dl className="arcops-email-provider-facts">
                        <div>
                          <dt>Account</dt>
                          <dd>{emailConnectionAccountLabel(connection)}</dd>
                        </div>
                        <div>
                          <dt>Product channels</dt>
                          <dd>
                            {connection.channels.send} send · {connection.channels.receive} receive
                          </dd>
                        </div>
                        <div>
                          <dt>Last check</dt>
                          <dd>
                            {connection.health.checked_at
                              ? new Date(connection.health.checked_at).toLocaleString()
                              : 'Not checked'}
                          </dd>
                        </div>
                        {quota && (
                          <div>
                            <dt>Usage &amp; limits</dt>
                            <dd>{quota}</dd>
                          </div>
                        )}
                      </dl>
                      {connection.health.error && (
                        <div className="arcops-integration-error" role="status">
                          {connection.health.error}
                        </div>
                      )}
                    </div>
                    <div className="arcops-email-provider-actions">
                      {connection.status === 'active' && (
                        <Button
                          variant="secondary"
                          type="button"
                          loading={
                            health.isPending && health.variables === connection.connection_uid
                          }
                          disabled={!canManage || health.isPending}
                          onClick={() => health.mutate(connection.connection_uid)}
                        >
                          Check health
                        </Button>
                      )}
                      {connection.status === 'revocation_failed' && (
                        <Button
                          variant="secondary"
                          type="button"
                          loading={retryCleanup.isPending}
                          disabled={!canManage || retryCleanup.isPending}
                          onClick={() => retryCleanup.mutate()}
                        >
                          Retry provider revoke
                        </Button>
                      )}
                      {connection.status === 'reconnect_required' && (
                        <Button
                          variant="primary"
                          type="button"
                          loading={pending}
                          disabled={!canManage || connect.isPending}
                          onClick={() =>
                            connect.mutate({
                              provider: provider.id,
                              connectionUid: connection.connection_uid,
                            })
                          }
                        >
                          Reauthorize
                        </Button>
                      )}
                      <DropdownMenu>
                        <DropdownMenu.Trigger
                          render={
                            <Button variant="secondary" type="button" icon={FiMore}>
                              Manage
                            </Button>
                          }
                          aria-label={`Manage ${provider.name}`}
                          disabled={!canManage}
                        />
                        <DropdownMenu.Content align="end" sideOffset={6}>
                          <DropdownMenu.Item
                            variant="danger"
                            onClick={() => setDisconnectTarget(connection)}
                          >
                            {connection.health.error === 'oauth_revoke_pending' ||
                            connection.status === 'disconnecting' ||
                            connection.status === 'revocation_failed'
                              ? 'Finish disconnect'
                              : 'Disconnect'}
                          </DropdownMenu.Item>
                        </DropdownMenu.Content>
                      </DropdownMenu>
                    </div>
                  </article>
                );
              });
            })}
          </div>
        )}
        {(connect.isError || health.isError || retryCleanup.isError) && (
          <div className="arcops-email-notice arcops-email-notice-error" role="alert">
            {connect.error?.message || health.error?.message || retryCleanup.error?.message}
          </div>
        )}
      </LayerCard>

      <LayerCard
        className="arcops-integration-inventory arcops-email-product-coverage"
        render={<section />}
      >
        <header className="arcops-integration-inventory-head">
          <div>
            <h2>Product coverage</h2>
            <p>Effective sending and receiving routes currently used by each product.</p>
          </div>
        </header>
        {(sites.isError || siteReadbacks.some((query) => query.isError)) && (
          <div className="dashboard-diagnostic" role="status">
            <strong>Some product routes are unavailable.</strong>
            <span>
              {sites.error?.message || siteReadbacks.find((query) => query.isError)?.error?.message}
            </span>
          </div>
        )}
        {!sites.isPending && activeSites.length === 0 && (
          <div className="state settings-empty">
            <FiGlobe aria-hidden="true" />
            <div>
              <strong>No active products</strong>
              <span>Add a product before configuring email routes.</span>
            </div>
          </div>
        )}
        {activeSites.length > 0 && (
          <div className="arcops-integration-inventory-table">
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head>Product</Table.Head>
                  <Table.Head>Sending</Table.Head>
                  <Table.Head>Receiving</Table.Head>
                  <Table.Head>Runtime status</Table.Head>
                  <Table.Head>
                    <span className="visually-hidden">Action</span>
                  </Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {productRows.map((row) => {
                  const runtime = emailProductRuntime(row);
                  return (
                    <Table.Row key={row.site.id}>
                      <Table.Cell>
                        <div className="arcops-email-product-name">
                          <strong>{row.site.name}</strong>
                          <small>{row.site.domain}</small>
                        </div>
                      </Table.Cell>
                      <Table.Cell>
                        {row.pending
                          ? 'Checking…'
                          : row.error
                            ? 'Unavailable'
                            : emailRouteLabel(row.sending, providerConnections)}
                      </Table.Cell>
                      <Table.Cell>
                        {row.pending
                          ? 'Checking…'
                          : row.error
                            ? 'Unavailable'
                            : emailRouteLabel(row.receiving, providerConnections)}
                      </Table.Cell>
                      <Table.Cell>
                        <IntegrationStatus variant={runtime.variant} label={runtime.label} />
                      </Table.Cell>
                      <Table.Cell>
                        <IntegrationActionLink
                          href={route.path(`/sites/${row.site.id}/integrations/email`)}
                          label={row.configured ? 'Review' : 'Configure'}
                        />
                      </Table.Cell>
                    </Table.Row>
                  );
                })}
              </Table.Body>
            </Table>
          </div>
        )}
      </LayerCard>

      <div className="arcops-email-scope-note">
        Provider resources stay in place when a connection is removed. Disconnecting only revokes
        Arcops authorization and disables routes that depend on it.
      </div>

      <LegacyEmailMigration
        workspaceId={workspaceId}
        canManage={canManage}
        connections={connections.data?.connections ?? []}
      />

      {disconnectTarget && (
        <SettingsDialog
          title={`Disconnect ${providerLabel(disconnectTarget.provider)}`}
          onClose={() => setDisconnectTarget(null)}
        >
          <div className="settings-confirm">
            <p>
              This disables {disconnectTarget.channels.send + disconnectTarget.channels.receive}{' '}
              Arcops email channels using this connection. Any queued delivery accepted under this
              authorization will fail safely. Provider resources are left in place.
            </p>
            {disconnect.isError && (
              <div className="form-error" role="alert">
                {disconnect.error.message}
              </div>
            )}
            <div className="settings-dialog-actions">
              <Button
                variant="secondary"
                type="button"
                disabled={disconnect.isPending}
                onClick={() => setDisconnectTarget(null)}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                type="button"
                loading={disconnect.isPending}
                disabled={disconnect.isPending}
                onClick={() => disconnect.mutate(disconnectTarget.connection_uid)}
              >
                Disconnect
              </Button>
            </div>
          </div>
        </SettingsDialog>
      )}
    </div>
  );
}

export function GscIntegrationsSettings({
  workspaceId,
  currentRole,
}: {
  workspaceId: string;
  currentRole: string;
}) {
  const queryClient = useQueryClient();
  const canManage = currentRole === 'owner' || currentRole === 'admin';
  const connections = useQuery({
    ...gscWorkspaceConnectionsQueryOptions(workspaceId),
    enabled: canManage,
  });
  const queryKey = gscWorkspaceConnectionsQueryOptions(workspaceId).queryKey;
  const workspaceConnections = (connections.data?.connections ?? []).filter(
    (item) => item.status !== 'disconnected',
  );
  const activeCount = workspaceConnections.filter((item) => item.status === 'active').length;
  const primaryConnection =
    workspaceConnections.find((item) => item.status === 'active') ?? workspaceConnections[0];
  const [disconnectTarget, setDisconnectTarget] = useState<GscWorkspaceConnection | null>(null);
  const [consentOpen, setConsentOpen] = useState(false);
  const [reconnectConnectionUid, setReconnectConnectionUid] = useState<string | undefined>(
    undefined,
  );
  const [oauthResult, setOauthResult] = useState<{ connected: boolean; error: string | null }>({
    connected: false,
    error: null,
  });
  const connect = useMutation({
    mutationFn: (connectionUid?: string) =>
      apiFetch<{ url: string }>('/api/gsc/connections/connect', {
        method: 'POST',
        body: JSON.stringify(connectionUid ? { connection_uid: connectionUid } : {}),
      }),
    onSuccess: ({ url }) => {
      window.location.assign(url);
    },
  });
  const disconnect = useMutation({
    mutationFn: (connectionUid: string) =>
      apiFetch<{ connection: GscWorkspaceConnection }>(
        `/api/gsc/connections/${encodeURIComponent(connectionUid)}/disconnect`,
        { method: 'POST' },
      ),
    onSuccess: () => {
      setDisconnectTarget(null);
    },
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey });
    },
  });
  const retryCleanup = useMutation({
    mutationFn: () =>
      apiFetch<{ ok: boolean }>('/api/gsc/oauth-cleanups/retry', { method: 'POST' }),
    onSettled: async () => {
      await queryClient.invalidateQueries({ queryKey });
    },
  });

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const connected = params.get('gsc_connected') === '1';
    const error = params.get('gsc_error');
    setOauthResult({ connected, error });
    if (!connected && !error) return;
    params.delete('gsc_connected');
    params.delete('gsc_error');
    const search = params.toString();
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${search ? `?${search}` : ''}${window.location.hash}`,
    );
  }, []);

  const badge = !canManage
    ? { variant: 'neutral' as const, label: 'Restricted' }
    : activeCount > 0
      ? { variant: 'success' as const, label: `${activeCount} connected` }
      : gscConnectionBadge(primaryConnection);

  return (
    <div className="settings-dashboard arcops-workspace-provider-page">
      <LayerCard className="settings-surface arcops-workspace-card" render={<section />}>
        <ProviderDetailHeader
          className="settings-surface-title arcops-provider-card-head"
          icon={<SiGooglesearchconsole className="arcops-brand-mark-google" aria-hidden="true" />}
          title="Google Search Console"
          description="Authorize Google accounts for this workspace, then choose a property for each product."
          status={badge}
          action={
            canManage ? (
              <div className="dashboard-panel-actions">
                <Button
                  variant={workspaceConnections.length > 0 ? 'secondary' : 'primary'}
                  type="button"
                  loading={connect.isPending}
                  disabled={connect.isPending}
                  onClick={() => {
                    setReconnectConnectionUid(undefined);
                    setConsentOpen(true);
                  }}
                >
                  {workspaceConnections.length > 0
                    ? 'Add another Google account'
                    : 'Connect Google'}
                </Button>
              </div>
            ) : undefined
          }
        />

        {oauthResult.connected && (
          <div className="arcops-email-notice arcops-email-notice-success" role="status">
            Google is connected. Choose a Search Console property from each product&apos;s
            Integrations page.
          </div>
        )}
        {oauthResult.error && (
          <div className="arcops-email-notice arcops-email-notice-error" role="alert">
            {oauthResult.error}
          </div>
        )}
        {!canManage && (
          <div className="arcops-email-notice">
            Only workspace owners and admins can manage Google authorization.
          </div>
        )}
        {canManage && connections.isPending && (
          <div className="state">Loading Google connection…</div>
        )}
        {canManage && connections.isError && (
          <DashboardError
            title="Google connection is unavailable"
            error={connections.error}
            onRetry={() => void connections.refetch()}
          />
        )}

        {connections.data && workspaceConnections.length === 0 && (
          <div className="arcops-provider-empty">
            <strong>No Google account connected</strong>
            <span>
              Connect the workspace first; product-level property selection becomes available
              afterward.
            </span>
          </div>
        )}
        {workspaceConnections.length > 0 && (
          <div className="arcops-email-provider-list">
            {workspaceConnections.map((conn) => {
              const connBadge = gscConnectionBadge(conn);
              const finishRequired =
                conn.status === 'disconnecting' || conn.status === 'revocation_failed';
              return (
                <article className="arcops-email-provider-row" key={conn.connection_uid}>
                  <span className="arcops-email-provider-icon">
                    <SiGooglesearchconsole
                      className="arcops-brand-mark-google"
                      aria-hidden="true"
                    />
                  </span>
                  <div className="arcops-email-provider-copy">
                    <div className="arcops-email-provider-title">
                      <h3>{conn.google_email || 'Connected Google account'}</h3>
                      <IntegrationStatus variant={connBadge.variant} label={connBadge.label} />
                    </div>
                    <dl className="arcops-email-provider-facts">
                      <div>
                        <dt>Property binding</dt>
                        <dd>
                          {typeof conn.bound_site_count === 'number'
                            ? `${conn.bound_site_count} ${conn.bound_site_count === 1 ? 'product' : 'products'}`
                            : 'Configured independently per product'}
                        </dd>
                      </div>
                      <div>
                        <dt>Connected</dt>
                        <dd>{new Date(conn.connected_at).toLocaleString()}</dd>
                      </div>
                    </dl>
                    {conn.health.error && (
                      <div className="arcops-integration-error" role="status">
                        {conn.health.error}
                      </div>
                    )}
                  </div>
                  {canManage && (
                    <div className="arcops-email-provider-actions">
                      {conn.status === 'revocation_failed' && (
                        <Button
                          variant="secondary"
                          type="button"
                          loading={retryCleanup.isPending}
                          disabled={retryCleanup.isPending}
                          onClick={() => retryCleanup.mutate()}
                        >
                          Retry provider revoke
                        </Button>
                      )}
                      {conn.status === 'reconnect_required' && (
                        <Button
                          variant="primary"
                          type="button"
                          loading={connect.isPending}
                          disabled={connect.isPending}
                          onClick={() => {
                            setReconnectConnectionUid(conn.connection_uid);
                            setConsentOpen(true);
                          }}
                        >
                          Reauthorize
                        </Button>
                      )}
                      <DropdownMenu>
                        <DropdownMenu.Trigger
                          render={
                            <Button
                              variant="ghost"
                              shape="square"
                              type="button"
                              icon={FiMore}
                              title="Google account options"
                            />
                          }
                          aria-label={`Manage ${conn.google_email || conn.connection_uid}`}
                          disabled={disconnect.isPending}
                        />
                        <DropdownMenu.Content align="end" sideOffset={6}>
                          <DropdownMenu.Item
                            variant="danger"
                            onClick={() => setDisconnectTarget(conn)}
                          >
                            {finishRequired ? 'Finish disconnect' : 'Disconnect'}
                          </DropdownMenu.Item>
                        </DropdownMenu.Content>
                      </DropdownMenu>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}
        {(connect.isError || disconnect.isError || retryCleanup.isError) && (
          <div className="arcops-email-notice arcops-email-notice-error" role="alert">
            {connect.error?.message || disconnect.error?.message || retryCleanup.error?.message}
          </div>
        )}
      </LayerCard>

      {disconnectTarget && (
        <SettingsDialog
          title="Disconnect Google Search Console"
          onClose={() => setDisconnectTarget(null)}
        >
          <div className="settings-confirm">
            <p>
              This disables every product binding that uses this workspace Google account.
              Historical GSC data remains stored for audit and can be reconnected later.
            </p>
            {disconnect.isError && (
              <div className="form-error" role="alert">
                {disconnect.error.message}
              </div>
            )}
            <div className="settings-dialog-actions">
              <Button
                variant="secondary"
                type="button"
                disabled={disconnect.isPending}
                onClick={() => setDisconnectTarget(null)}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                type="button"
                loading={disconnect.isPending}
                disabled={disconnect.isPending}
                onClick={() => disconnect.mutate(disconnectTarget.connection_uid)}
              >
                Disconnect
              </Button>
            </div>
          </div>
        </SettingsDialog>
      )}
      <ConnectorConsentDialog
        icon={<SiGooglesearchconsole size={14} />}
        open={consentOpen}
        pending={connect.isPending}
        content={gscConsentContent(
          'Connect Google Search Console so your Employee can see which queries and pages Google actually shows for your websites.',
        )}
        onOpenChange={(nextOpen) => {
          setConsentOpen(nextOpen);
          if (!nextOpen) setReconnectConnectionUid(undefined);
        }}
        onContinue={() => {
          const targetUid = reconnectConnectionUid;
          setConsentOpen(false);
          setReconnectConnectionUid(undefined);
          connect.mutate(targetUid);
        }}
      />
    </div>
  );
}

function gscConnectionBadge(connection: GscWorkspaceConnection | undefined): {
  variant: BadgeVariant;
  label: string;
} {
  if (!connection || connection.status === 'disconnected')
    return { variant: 'neutral', label: 'Not connected' };
  if (connection.status === 'active' && connection.health.status !== 'fail')
    return { variant: 'success', label: 'Connected' };
  if (connection.status === 'reconnect_required')
    return { variant: 'warning', label: 'Reconnect required' };
  if (connection.status === 'disconnecting' || connection.status === 'revocation_failed')
    return { variant: 'error', label: 'Finish disconnect' };
  return { variant: 'error', label: 'Attention required' };
}

function LegacyEmailMigration({
  workspaceId,
  canManage,
  connections,
}: {
  workspaceId: string;
  canManage: boolean;
  connections: EmailConnection[];
}) {
  const queryClient = useQueryClient();
  const legacy = useQuery({
    ...legacyEmailSourcesQueryOptions(workspaceId),
    enabled: canManage,
  });
  const [provider, setProvider] = useState<EmailProvider>('resend');
  const [sourceSiteId, setSourceSiteId] = useState('');
  const [sharedSiteIds, setSharedSiteIds] = useState<number[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const [adoptedCount, setAdoptedCount] = useState<number | null>(null);
  const providers = (['resend', 'cloudflare_email'] as const).filter((candidate) =>
    legacy.data?.sites.some((site) => site.providers.includes(candidate)),
  );
  const sourceSites = (legacy.data?.sites ?? []).filter((site) =>
    site.providers.includes(provider),
  );
  const sourceSite = sourceSites.find((site) => String(site.id) === sourceSiteId);

  useEffect(() => {
    if (providers.length === 0) return;
    if (!providers.includes(provider)) setProvider(providers[0]);
  }, [provider, providers.join(',')]);

  useEffect(() => {
    const first = sourceSites[0];
    if (!first) {
      setSourceSiteId('');
      setSharedSiteIds([]);
      return;
    }
    if (!sourceSites.some((site) => String(site.id) === sourceSiteId)) {
      setSourceSiteId(String(first.id));
      setSharedSiteIds([first.id]);
      setConfirmed(false);
    }
  }, [provider, sourceSiteId, sourceSites.map((site) => site.id).join(',')]);

  const adopt = useMutation({
    mutationFn: () =>
      apiFetch<{
        connection: EmailConnection;
        adopted_sites: Array<{ id: number; domain: string; directions: Array<'send' | 'receive'> }>;
      }>(`/api/email/connections/${provider}/adopt-legacy`, {
        method: 'POST',
        body: JSON.stringify({
          source_site_id: Number(sourceSiteId),
          shared_site_ids: sharedSiteIds,
          confirm: true,
        }),
      }),
    onSuccess: async (result) => {
      setAdoptedCount(result.adopted_sites.length);
      setConfirmed(false);
      await queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] });
    },
  });

  if (legacy.isPending || legacy.isError || providers.length === 0) return null;
  const existingConnection = connections.find((connection) => connection.provider === provider);
  const providerExactRetryPossible =
    existingConnection?.status === 'active' && existingConnection.auth_mode === 'api_token';
  const providerDisconnectPending = Boolean(
    existingConnection &&
    existingConnection.status !== 'disconnected' &&
    !providerExactRetryPossible,
  );
  return (
    <LayerCard
      className="settings-surface arcops-workspace-card arcops-email-legacy-migration"
      render={<section />}
    >
      <div className="settings-surface-title">
        <h2>Migrate legacy credentials</h2>
        <p>
          Import an existing product token into workspace scope without changing provider resources
          or live routing.
        </p>
      </div>
      <div className="arcops-email-legacy-body">
        <div className="arcops-email-legacy-selects">
          <Select<EmailProvider>
            label="Provider"
            value={provider}
            items={providers.map((item) => ({ value: item, label: providerLabel(item) }))}
            onValueChange={(value) => {
              if (!value) return;
              setProvider(value);
              setSourceSiteId('');
              setSharedSiteIds([]);
              setConfirmed(false);
              setAdoptedCount(null);
            }}
          />
          <Select<string>
            label="Credential source"
            value={sourceSiteId || null}
            items={sourceSites.map((site) => ({
              value: String(site.id),
              label: `${site.name} · ${site.domain}`,
            }))}
            onValueChange={(value) => {
              const id = Number(value);
              setSourceSiteId(value ?? '');
              setSharedSiteIds(Number.isInteger(id) ? [id] : []);
              setConfirmed(false);
              setAdoptedCount(null);
            }}
          />
        </div>
        {sourceSite && (
          <fieldset className="arcops-email-shared-sites">
            <legend>Confirm every product that used this exact credential</legend>
            {(legacy.data?.sites ?? []).map((site) => {
              const checked = sharedSiteIds.includes(site.id);
              const isSource = site.id === sourceSite.id;
              return (
                <label key={site.id}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={isSource}
                    onChange={(event) => {
                      setSharedSiteIds((current) =>
                        event.target.checked
                          ? [...new Set([...current, site.id])]
                          : current.filter((id) => id !== site.id),
                      );
                      setConfirmed(false);
                    }}
                  />
                  <span>
                    <strong>{site.name}</strong>
                    <small>
                      {site.domain}
                      {isSource ? ' · source' : ''}
                    </small>
                  </span>
                </label>
              );
            })}
          </fieldset>
        )}
        <label className="arcops-email-migration-confirm">
          <input
            type="checkbox"
            checked={confirmed}
            onChange={(event) => setConfirmed(event.target.checked)}
          />
          <span>
            I confirm these sites used the same provider credential. Create draft channels only.
          </span>
        </label>
        {providerExactRetryPossible && (
          <div className="arcops-email-notice">
            An active legacy {providerLabel(provider)} connection already exists. Import is accepted
            only when this source decrypts to that exact grant; a different token or account is
            rejected without changing it.
          </div>
        )}
        {providerDisconnectPending && (
          <div className="arcops-email-notice">
            Finish disconnecting the current {providerLabel(provider)} grant before importing legacy
            credentials.
          </div>
        )}
        {adoptedCount != null && (
          <div className="arcops-email-notice arcops-email-notice-success" role="status">
            {adoptedCount > 0
              ? `Draft channels created for ${adoptedCount} product${adoptedCount === 1 ? '' : 's'}. Existing product channels were left unchanged.`
              : 'Workspace credential imported. Every selected product already had email channels, so no channel was changed.'}
          </div>
        )}
        {adopt.isError && (
          <div className="arcops-email-notice arcops-email-notice-error" role="alert">
            {adopt.error.message}
          </div>
        )}
        <div className="arcops-email-legacy-actions">
          <Button
            variant="primary"
            type="button"
            loading={adopt.isPending}
            disabled={
              !canManage ||
              providerDisconnectPending ||
              !sourceSiteId ||
              sharedSiteIds.length === 0 ||
              !confirmed ||
              adopt.isPending
            }
            onClick={() => adopt.mutate()}
          >
            Import as workspace connection
          </Button>
        </div>
      </div>
    </LayerCard>
  );
}

function providerLabel(provider: EmailProvider): string {
  return provider === 'resend' ? 'Resend' : 'Cloudflare Email';
}

function emailRouteLabel(
  item: IntegrationReadbackItem | undefined,
  connections: EmailConnection[],
): string {
  if (!item || item.effective_route.source === 'none') return 'Not configured';
  const connection = item.grant_uid
    ? connections.find((candidate) => candidate.connection_uid === item.grant_uid)
    : undefined;
  if (connection) return providerLabel(connection.provider);
  if (
    item.effective_route.source === 'legacy_observed' ||
    item.effective_route.source === 'legacy_fallback'
  ) {
    return 'Cloudflare Email';
  }
  if (item.effective_route.source === 'compatibility') return 'Legacy provider';
  return 'Configured provider';
}

function emailProductRuntime(row: {
  configured: boolean;
  attention: boolean;
  pending: boolean;
  error: Error | null;
  sending?: IntegrationReadbackItem;
  receiving?: IntegrationReadbackItem;
}): { variant: BadgeVariant; label: string } {
  if (row.pending) return { variant: 'neutral', label: 'Checking…' };
  if (row.error) return { variant: 'error', label: 'Unavailable' };
  if (row.attention) return { variant: 'error', label: 'Needs attention' };
  if (!row.configured) return { variant: 'neutral', label: 'Not configured' };
  return { variant: 'success', label: 'Active' };
}

function formatProviderQuota(connection: EmailConnection): string | null {
  const quota = connection.external_account?.quota;
  const rateLimit = connection.external_account?.rateLimit;
  const parts = [
    quota?.dailyUsed ? `daily used ${quota.dailyUsed}` : null,
    quota?.monthlyUsed ? `monthly used ${quota.monthlyUsed}` : null,
    rateLimit?.remaining != null && rateLimit.limit != null
      ? `${rateLimit.remaining}/${rateLimit.limit} API requests remaining`
      : rateLimit?.remaining != null
        ? `${rateLimit.remaining} API requests remaining`
        : null,
    rateLimit?.resetSeconds != null ? `resets in ${rateLimit.resetSeconds}s` : null,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : null;
}

function connectionBadge(connection: EmailConnection | undefined): {
  variant: BadgeVariant;
  label: string;
} {
  if (!connection || connection.status === 'disconnected')
    return { variant: 'neutral', label: 'Not connected' };
  if (connection.status === 'active' && connection.health.status !== 'fail') {
    return connection.channels.send + connection.channels.receive === 0
      ? { variant: 'warning', label: 'Connected · Not in use' }
      : { variant: 'success', label: 'Connected' };
  }
  if (connection.status === 'reconnect_required')
    return { variant: 'warning', label: 'Reconnect required' };
  if (connection.status === 'disconnecting' || connection.status === 'revocation_failed')
    return { variant: 'error', label: 'Finish disconnect' };
  return { variant: 'error', label: 'Attention required' };
}

function workspaceConnectionBadge(
  status: string | undefined,
  health?: string | null,
): { variant: BadgeVariant; label: string } {
  if (!status || status === 'disconnected') return { variant: 'neutral', label: 'Not connected' };
  if (status === 'active' && health !== 'fail') return { variant: 'success', label: 'Connected' };
  if (status === 'reconnect_required') return { variant: 'warning', label: 'Reconnect required' };
  if (status === 'disconnecting' || status === 'revocation_failed')
    return { variant: 'error', label: 'Finish disconnect' };
  return { variant: 'error', label: 'Attention required' };
}

export function ApiKeysSettings({
  workspaceId,
  currentRole,
}: {
  workspaceId: string;
  currentRole: string;
}) {
  const queryClient = useQueryClient();
  const sessionState = useSession();
  const currentUserId =
    sessionState.status === 'authed' ? (sessionState.session.user?.id ?? null) : null;
  const [showCreate, setShowCreate] = useState(false);
  const [createdKey, setCreatedKey] = useState<CreatedApiKey | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<ApiKey | null>(null);
  const [name, setName] = useState('');
  const [scope, setScope] = useState<Scope>('read');
  const [siteAccessMode, setSiteAccessMode] = useState<'all' | 'selected'>('all');
  const [selectedSiteIds, setSelectedSiteIds] = useState<string[]>([]);
  const [copied, setCopied] = useState(false);
  const [setupCopied, setSetupCopied] = useState(false);
  const [toolEnvCopied, setToolEnvCopied] = useState(false);
  const [createdToolEnvCopied, setCreatedToolEnvCopied] = useState(false);
  const keys = useQuery(apiKeysQueryOptions(workspaceId));
  const sites = useQuery({
    ...sitesQueryOptions(workspaceId, false),
    enabled: Boolean(workspaceId),
  });
  const canGrantElevated = currentRole === 'owner' || currentRole === 'admin';
  const parsedSelectedSiteIds = useMemo(
    () => selectedSiteIds.map(Number).filter((id) => Number.isInteger(id) && id > 0),
    [selectedSiteIds],
  );
  const queryKey = apiKeysQueryOptions(workspaceId).queryKey;
  const createKey = useMutation({
    mutationFn: () =>
      apiFetch<{ apiKey: CreatedApiKey }>('/api/auth/api-keys', {
        method: 'POST',
        body: JSON.stringify({
          name: name.trim(),
          scope,
          organizationId: workspaceId,
          ...(siteAccessMode === 'selected' && parsedSelectedSiteIds.length > 0
            ? { siteIds: parsedSelectedSiteIds }
            : {}),
        }),
      }),
    onSuccess: async ({ apiKey }) => {
      setCreatedKey(apiKey);
      setCopied(false);
      await queryClient.invalidateQueries({ queryKey });
    },
  });
  const revokeKey = useMutation({
    mutationFn: (keyId: string) =>
      apiFetch(
        `/api/auth/api-keys/${encodeURIComponent(keyId)}?organizationId=${encodeURIComponent(workspaceId)}`,
        { method: 'DELETE' },
      ),
    onSuccess: async () => {
      setRevokeTarget(null);
      await queryClient.invalidateQueries({ queryKey });
    },
  });
  const keyList = keys.data?.apiKeys ?? [];
  const activeCount = keyList.filter((key) => key.enabled).length;
  const copySetupPrompt = async () => {
    if (!(await copyToClipboard(buildAgentInstallPrompt(resolveRuntimeOrigin())))) return;
    setSetupCopied(true);
    window.setTimeout(() => setSetupCopied(false), 1800);
  };
  const copySelfHostedToolEnv = async (toolKey = 'arcops_live_your_write_api_key') => {
    const snippet = [
      'ARCOPS_SELF_HOSTED=1',
      `ARCOPS_TOOL_KEY=${toolKey}`,
      'ARCOPS_TOOL_URL=https://arcops.cc',
    ].join('\n');
    if (!(await copyToClipboard(snippet))) return false;
    return true;
  };

  const closeCreate = () => {
    if (createKey.isPending) return;
    setShowCreate(false);
    setCreatedKey(null);
    setCopied(false);
    setName('');
    setScope('read');
    setSiteAccessMode('all');
    setSelectedSiteIds([]);
    createKey.reset();
  };

  return (
    <div className="settings-dashboard arcops-agent-access-page">
      <LayerCard className="arcops-agent-connect-card" render={<section />}>
        <div className="arcops-agent-connect-main">
          <div>
            <h2>Connect a coding agent</h2>
            <p>
              Paste one maintained prompt into Claude Code, Codex, or another coding agent. It
              installs the Arcops CLI and Skills.
            </p>
          </div>
          <Button
            variant="primary"
            icon={FiCopy}
            type="button"
            onClick={() => void copySetupPrompt()}
          >
            {setupCopied ? 'Prompt copied' : 'Copy setup prompt'}
          </Button>
        </div>
        <dl className="arcops-agent-access-summary">
          <div>
            <dt>Setup</dt>
            <dd>One prompt</dd>
          </div>
          <div>
            <dt>Interface</dt>
            <dd>CLI + Skills</dd>
          </div>
          <div>
            <dt>Authentication</dt>
            <dd>Scoped API key</dd>
          </div>
        </dl>
      </LayerCard>

      <LayerCard className="arcops-agent-connect-card" render={<section />}>
        <div className="arcops-agent-connect-main">
          <div>
            <h2>Self-Hosted Tools Key</h2>
            <p>
              Point self-hosted Arcops instances to Managed Tool Credits using a write-scoped API
              key for DataForSEO, SERP, and Authority calls.
            </p>
          </div>
          <Button
            variant="secondary"
            icon={FiCopy}
            type="button"
            onClick={() => {
              void copySelfHostedToolEnv().then((ok) => {
                if (!ok) return;
                setToolEnvCopied(true);
                window.setTimeout(() => setToolEnvCopied(false), 1800);
              });
            }}
          >
            {toolEnvCopied ? 'Copied .env snippet' : 'Copy .env snippet'}
          </Button>
        </div>
        <dl className="arcops-agent-access-summary">
          <div>
            <dt>Proxy endpoint</dt>
            <dd>https://arcops.cc</dd>
          </div>
          <div>
            <dt>Required scope</dt>
            <dd>Write or Send</dd>
          </div>
          <div>
            <dt>Environment</dt>
            <dd>ARCOPS_TOOL_KEY + ARCOPS_TOOL_URL</dd>
          </div>
        </dl>
      </LayerCard>

      <LayerCard className="arcops-agent-keys-card" render={<section />}>
        <header className="arcops-agent-keys-head">
          <div>
            <h2>API keys</h2>
            <p>Use a separate key for each agent or environment. Plaintext is shown once.</p>
          </div>
          <div className="arcops-agent-keys-actions">
            <Badge variant={activeCount > 0 ? 'success' : 'neutral'} appearance="dot">
              {formatCount(activeCount)} active
            </Badge>
            <Button
              variant="primary"
              icon={FiPlus}
              type="button"
              onClick={() => setShowCreate(true)}
            >
              Create key
            </Button>
          </div>
        </header>
        {keys.isPending && <div className="state arcops-agent-keys-state">Loading API keys…</div>}
        {keys.isError && (
          <div className="arcops-agent-keys-state">
            <DashboardError
              title="API keys are unavailable"
              error={keys.error}
              onRetry={() => void keys.refetch()}
            />
          </div>
        )}
        {keys.data && keyList.length === 0 && (
          <div className="state settings-empty arcops-agent-keys-empty">
            <FiKey aria-hidden="true" />
            <div>
              <strong>No API keys</strong>
              <span>Create one when an agent is ready to connect.</span>
            </div>
          </div>
        )}
        {keys.data && keyList.length > 0 && (
          <div className="arcops-agent-keys-table">
            <Table aria-label="Workspace API keys">
              <Table.Header>
                <Table.Row>
                  <Table.Head>Name</Table.Head>
                  <Table.Head>Permission</Table.Head>
                  <Table.Head>Product access</Table.Head>
                  <Table.Head>Last used</Table.Head>
                  <Table.Head>Status</Table.Head>
                  <Table.Head>
                    <span className="visually-hidden">Actions</span>
                  </Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {keyList.map((key) => (
                  <Table.Row key={key.id}>
                    <Table.Cell>
                      <div className="arcops-agent-key-name">
                        <strong>{key.name}</strong>
                        <small>
                          {key.prefix}
                          {key.start ? ` · ${key.start}` : ''}
                        </small>
                      </div>
                    </Table.Cell>
                    <Table.Cell>
                      <Badge variant="neutral">{formatApiKeyScopeLabel(key.scope)}</Badge>
                    </Table.Cell>
                    <Table.Cell>{formatApiKeySitesLabel(key, sites.data?.sites)}</Table.Cell>
                    <Table.Cell>
                      <span className="arcops-agent-key-last-used">
                        {key.lastRequest ? formatKeyActivity(key.lastRequest) : 'Never'}
                      </span>
                    </Table.Cell>
                    <Table.Cell>
                      <Badge variant={key.enabled ? 'success' : 'neutral'} appearance="dot">
                        {key.enabled ? 'Active' : 'Revoked'}
                      </Badge>
                    </Table.Cell>
                    <Table.Cell>
                      {canRevokeApiKey(key, currentRole, currentUserId) ? (
                        <DropdownMenu>
                          <DropdownMenu.Trigger
                            render={
                              <Button
                                variant="ghost"
                                shape="square"
                                size="sm"
                                icon={FiMore}
                                type="button"
                                aria-label={`Manage ${key.name}`}
                              />
                            }
                          />
                          <DropdownMenu.Content align="end" sideOffset={6}>
                            <DropdownMenu.Item
                              variant="danger"
                              onClick={() => setRevokeTarget(key)}
                            >
                              Revoke key
                            </DropdownMenu.Item>
                          </DropdownMenu.Content>
                        </DropdownMenu>
                      ) : null}
                    </Table.Cell>
                  </Table.Row>
                ))}
              </Table.Body>
            </Table>
          </div>
        )}
      </LayerCard>
      {sites.isError && (
        <div className="dashboard-diagnostic" role="status">
          <strong>Product access is unavailable.</strong>
          <span>{sites.error.message}</span>
        </div>
      )}

      {showCreate && (
        <SettingsDialog
          className="arcops-api-key-dialog"
          title={createdKey ? 'API key created' : 'Create API key'}
          onClose={closeCreate}
        >
          {createdKey ? (
            <div className="api-key-reveal">
              <div className="settings-dialog-notice">
                <strong>Save this key now.</strong>
                <span>For security, Arcops cannot show it again after this dialog closes.</span>
              </div>
              <div className="arcops-api-key-secret">
                <span>API key</span>
                <code>{createdKey.key}</code>
              </div>
              <Button
                className="btn-block"
                variant="primary"
                icon={FiCopy}
                type="button"
                onClick={() =>
                  void copyToClipboard(createdKey.key).then((didCopy) => setCopied(didCopy))
                }
              >
                {copied ? 'API key copied' : 'Copy API key'}
              </Button>
              <div className="arcops-api-key-reveal-actions">
                <Button variant="secondary" type="button" onClick={() => void copySetupPrompt()}>
                  {setupCopied ? 'Setup prompt copied' : 'Copy setup prompt'}
                </Button>
                {(createdKey.scope === 'write' || createdKey.scope === 'send') && (
                  <Button
                    variant="secondary"
                    type="button"
                    onClick={() => {
                      void copySelfHostedToolEnv(createdKey.key).then((ok) => {
                        if (!ok) return;
                        setCreatedToolEnvCopied(true);
                        window.setTimeout(() => setCreatedToolEnvCopied(false), 1800);
                      });
                    }}
                  >
                    {createdToolEnvCopied ? 'Tools .env copied' : 'Copy Tools .env'}
                  </Button>
                )}
                <Button variant="secondary" type="button" onClick={closeCreate}>
                  Done
                </Button>
              </div>
            </div>
          ) : (
            <form
              className="settings-dialog-form arcops-api-key-form"
              onSubmit={(event) => {
                event.preventDefault();
                createKey.mutate();
              }}
            >
              <p className="arcops-api-key-dialog-intro">
                Create a separate credential for each agent or environment. Choose the narrowest
                access it needs.
              </p>
              <Input
                id="api-key-name"
                label="Key name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="My Laptop · Codex"
                maxLength={80}
                autoFocus
                required
              />
              <Radio.Group<Scope>
                className="arcops-api-key-permissions"
                legend="Permission"
                appearance="card"
                value={scope}
                onValueChange={(value) => setScope(value)}
              >
                <Radio.Item<Scope> value="read" label="Read" description="View data and health" />
                <Radio.Item<Scope>
                  value="agent_runtime"
                  label="Agent Runtime"
                  description="Personal least-privilege scope for local arcops daemon — binds runtime to your user account (default-private dispatch)"
                />
                {canGrantElevated && (
                  <Radio.Item<Scope>
                    value="write"
                    label="Write"
                    description="Change configuration"
                  />
                )}
                {canGrantElevated && (
                  <Radio.Item<Scope> value="send" label="Send" description="Write and send email" />
                )}
              </Radio.Group>
              <div className="arcops-api-key-product-field">
                <Select<'all' | 'selected'>
                  label="Product access"
                  value={siteAccessMode}
                  items={[
                    { value: 'all', label: 'All products' },
                    { value: 'selected', label: 'Selected products' },
                  ]}
                  onValueChange={(value) =>
                    setSiteAccessMode(value === 'selected' ? 'selected' : 'all')
                  }
                />
                {siteAccessMode === 'selected' && (sites.data?.sites?.length ?? 0) > 0 && (
                  <Checkbox.Group
                    legend="Allowed products"
                    value={selectedSiteIds}
                    onValueChange={setSelectedSiteIds}
                    className="arcops-event-checkboxes"
                  >
                    {(sites.data?.sites ?? []).map((site) => (
                      <Checkbox.Item
                        key={site.id}
                        value={String(site.id)}
                        label={`${site.name} · ${site.domain}`}
                      />
                    ))}
                  </Checkbox.Group>
                )}
                <p>
                  Limit the key to one or more products whenever the agent does not need
                  workspace-wide access.
                </p>
              </div>
              <div className="arcops-api-key-access-summary" role="status">
                <FiShield aria-hidden="true" />
                <div>
                  <small>Access summary</small>
                  <strong>
                    {formatApiKeyScopeLabel(scope)} access ·{' '}
                    {siteAccessMode === 'selected'
                      ? formatApiKeySitesLabel(
                          { siteId: null, siteIds: parsedSelectedSiteIds },
                          sites.data?.sites,
                        )
                      : 'All products'}
                  </strong>
                  <span>
                    {apiKeyScopeDescription(
                      scope,
                      siteAccessMode === 'selected' && parsedSelectedSiteIds.length > 0,
                    )}
                  </span>
                </div>
              </div>
              {createKey.isError && <div className="form-error">{createKey.error.message}</div>}
              <div className="settings-dialog-actions arcops-api-key-form-actions">
                <Button variant="secondary" type="button" onClick={closeCreate}>
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  type="submit"
                  loading={createKey.isPending}
                  disabled={
                    !name.trim() ||
                    createKey.isPending ||
                    (siteAccessMode === 'selected' && parsedSelectedSiteIds.length === 0)
                  }
                >
                  Create key
                </Button>
              </div>
            </form>
          )}
        </SettingsDialog>
      )}

      {revokeTarget && (
        <SettingsDialog
          title="Revoke API key"
          onClose={() => !revokeKey.isPending && setRevokeTarget(null)}
        >
          <div className="settings-confirm">
            <p>
              <strong>{revokeTarget.name}</strong> will immediately stop working for every CLI or
              integration using it.
            </p>
            {revokeKey.isError && <div className="form-error">{revokeKey.error.message}</div>}
            <div className="settings-dialog-actions">
              <Button
                variant="secondary"
                type="button"
                onClick={() => setRevokeTarget(null)}
                disabled={revokeKey.isPending}
              >
                Cancel
              </Button>
              <Button
                variant="destructive"
                type="button"
                loading={revokeKey.isPending}
                onClick={() => revokeKey.mutate(revokeTarget.id)}
                disabled={revokeKey.isPending}
              >
                Revoke key
              </Button>
            </div>
          </div>
        </SettingsDialog>
      )}
    </div>
  );
}

export function SettingsDialog({
  className,
  title,
  onClose,
  children,
}: {
  className?: string;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog className={`arcops-settings-dialog${className ? ` ${className}` : ''}`} size="lg">
        <header className="arcops-settings-dialog-header">
          <Dialog.Title>{title}</Dialog.Title>
          <Button
            variant="ghost"
            shape="square"
            size="sm"
            icon={FiX}
            type="button"
            aria-label="Close dialog"
            onClick={onClose}
          />
        </header>
        <div className="arcops-settings-dialog-body">{children}</div>
      </Dialog>
    </Dialog.Root>
  );
}

function formatKeyActivity(value: string): string {
  return new Date(value).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatApiKeyScopeLabel(scope: Scope): string {
  if (scope === 'agent_runtime') return 'Agent Runtime';
  return titleCase(scope);
}

function apiKeyScopeDescription(scope: Scope, siteScoped: boolean): string {
  const coverage = siteScoped ? 'the selected product(s)' : 'every product in this workspace';
  if (scope === 'read')
    return `Can view ${coverage}, but cannot change configuration or send email.`;
  if (scope === 'agent_runtime')
    return `Personal least-privilege scope for local arcops daemon on ${coverage} — binds runtime ownership to your user account (default-private dispatch); cannot send replies, approve drafts, or modify settings.`;
  if (scope === 'write') return `Can view and change ${coverage}, but cannot send outbound email.`;
  return `Can change ${coverage} and perform outbound email actions.`;
}

function titleCase(value: string): string {
  return value.replace(/\b\w/g, (letter) => letter.toUpperCase());
}
