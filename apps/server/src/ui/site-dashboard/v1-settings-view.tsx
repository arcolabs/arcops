import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Button } from '@cloudflare/kumo/components/button';
import { CreditCardIcon, CubeIcon, PlugsConnectedIcon } from '@phosphor-icons/react';

import { apiFetch } from '@/ui/query-request';
import {
  githubSiteBindingQueryOptions,
  siteConfigQueryOptions,
  siteGitSourceQueryOptions,
  siteGscDoctorQueryOptions,
  sitesQueryOptions,
} from '@/ui/query-options';
import { SiteMark } from '@/ui/site-mark';
import { SettingsDialog } from '@/ui/workspace-settings';
import { useWorkspaceRoute } from '@/ui/workspace-route';
import { BillingView } from './billing-view';
import { EmailProviderPanel, type EmailIntegrationView } from './integrations/email-panel';
import { GithubProviderPanel } from './integrations/github-panel';
import { GscProviderPanel } from './integrations/gsc-panel';
import { StripeProviderPanel } from './integrations/stripe-panel';
import { TelegramSettings } from './telegram-settings';
import { V1SecondaryNavLayout, type V1SecondaryNavGroup } from './v1-secondary-nav';
import './v1-view.css';

export type V1SettingsTab =
  | 'connections'
  | 'billing'
  | 'product'
  | 'workspace-general'
  | 'workspace-members'
  | 'account';

const TAB_META: Record<
  V1SettingsTab,
  {
    title: string;
    description: string;
    scopeType: 'product' | 'workspace' | 'account';
  }
> = {
  connections: {
    title: 'Connections',
    description:
      'Connect your GitHub repository, Google Search Console, and Business Email mailbox for this product.',
    scopeType: 'product',
  },
  billing: {
    title: 'Subscription & Billing',
    description: 'Manage the active plan, trial window, and invoices for this product.',
    scopeType: 'product',
  },
  product: {
    title: 'Product Details',
    description: 'Product identity, domain binding, and lifecycle controls.',
    scopeType: 'product',
  },
  'workspace-general': {
    title: 'Workspace General',
    description: 'Manage this workspace’s name, logo, and URL slug.',
    scopeType: 'workspace',
  },
  'workspace-members': {
    title: 'Members',
    description: 'Invite teammates and manage roles across this workspace.',
    scopeType: 'workspace',
  },
  account: {
    title: 'Account',
    description: 'Your personal profile and active session.',
    scopeType: 'account',
  },
};

export function V1SettingsView({
  siteId,
  workspaceId,
  canManage = true,
  initialTab,
  billingReturnState,
}: {
  siteId: number;
  workspaceId: string;
  canManage?: boolean;
  initialTab?: V1SettingsTab;
  billingReturnState?: 'success' | 'canceled';
}) {
  const [activeTab, setActiveTab] = useState<V1SettingsTab>(
    () => initialTab ?? (billingReturnState ? 'billing' : 'product'),
  );

  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const route = useWorkspaceRoute();

  useEffect(() => {
    const isModalTab =
      initialTab === 'connections' ||
      initialTab === 'billing' ||
      initialTab === 'workspace-general' ||
      initialTab === 'workspace-members' ||
      initialTab === 'account' ||
      Boolean(billingReturnState);
    if (!isModalTab) return;
    const modalTab =
      initialTab === 'workspace-members'
        ? 'members'
        : initialTab === 'workspace-general' || initialTab === 'account'
          ? 'general'
          : 'usage';
    const targetHash =
      initialTab === 'connections'
        ? 'connect'
        : modalTab === 'members'
          ? 'settings-members'
          : modalTab === 'general'
            ? 'settings'
            : 'upgrade';
    if (initialTab === 'connections') {
      route.onOpenConnectAppsModal?.();
    } else {
      route.onOpenSettingsModal?.(modalTab);
    }
    if (route.slug && siteId > 0) {
      void navigate({
        to: '/w/$workspaceSlug/sites/$id/$view',
        params: { workspaceSlug: route.slug, id: String(siteId), view: 'overview' },
        hash: targetHash,
        replace: true,
      });
    }
  }, [billingReturnState, initialTab, navigate, route, siteId]);

  const sitesQuery = useQuery({
    ...sitesQueryOptions(workspaceId, false),
    enabled: Boolean(workspaceId),
  });
  const configQuery = useQuery({
    ...siteConfigQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId),
  });
  const github = useQuery({
    ...githubSiteBindingQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId),
  });
  const source = useQuery({
    ...siteGitSourceQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId),
  });
  const gsc = useQuery({
    ...siteGscDoctorQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId),
  });

  const [showArchiveConfirm, setShowArchiveConfirm] = useState(false);
  const [emailView, setEmailView] = useState<EmailIntegrationView>('overview');

  const archiveSite = useMutation({
    mutationFn: (archived: boolean) =>
      apiFetch(`/api/sites/${siteId}`, { method: 'PUT', body: JSON.stringify({ archived }) }),
    onSuccess: async () => {
      setShowArchiveConfirm(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'site', siteId] }),
        queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'sites'] }),
      ]);
      await navigate({ to: route.path('/overview') });
    },
  });

  const siteOverview = sitesQuery.data?.sites.find((s) => s.id === siteId);
  const productName = configQuery.data?.site.name ?? siteOverview?.name ?? 'Product';
  const productDomain = configQuery.data?.site.domain ?? siteOverview?.domain ?? '';
  const productLogoUrl = siteOverview?.logo_url ?? null;

  const githubReady = github.data?.binding?.binding_status === 'active';
  const gscReady = gsc.data?.effective_route.status === 'pass';
  const probe = source.data?.source?.build_probe;

  const navGroups = useMemo<V1SecondaryNavGroup<V1SettingsTab>[]>(
    () =>
      siteId > 0
        ? [
            {
              label: productName,
              tag: 'Product',
              mark: (
                <SiteMark
                  name={productName}
                  domain={productDomain}
                  logoUrl={productLogoUrl}
                  size="small"
                />
              ),
              items: [
                {
                  id: 'connections' as const,
                  label: 'Connections',
                  icon: <PlugsConnectedIcon weight="regular" />,
                  statusDot: githubReady && gscReady ? ('ready' as const) : ('attention' as const),
                },
                {
                  id: 'billing' as const,
                  label: 'Subscription',
                  icon: <CreditCardIcon weight="regular" />,
                },
                {
                  id: 'product' as const,
                  label: 'Product Details',
                  icon: <CubeIcon weight="regular" />,
                },
              ],
            },
          ]
        : [],
    [githubReady, gscReady, productDomain, productLogoUrl, productName, siteId],
  );

  const meta = TAB_META[activeTab];
  const scopeLabel = productName;

  return (
    <V1SecondaryNavLayout<V1SettingsTab>
      railTitle="Settings"
      railAriaLabel="Settings navigation"
      groups={navGroups}
      activeId={activeTab}
      onSelect={(next) => setActiveTab(next)}
      headerTitle={meta.title}
      headerScope={scopeLabel}
      headerDescription={meta.description}
    >
      {/* 1. Product: Connections */}
      {activeTab === 'connections' && (
        <>
          <section className="arcops-v1-section-block" aria-labelledby="conn-github-title">
            <div className="arcops-v1-section-head">
              <div>
                <h2 id="conn-github-title">GitHub repository</h2>
                <p>
                  Connect your GitHub repository to track codebase metadata and deployment context.
                </p>
              </div>
              <span
                className="arcops-v1-conn-status-pill"
                data-status={githubReady ? 'ready' : 'attention'}
              >
                <i />
                <span>
                  {github.isPending
                    ? 'Checking…'
                    : githubReady
                      ? probe?.status === 'ready'
                        ? 'Connected · Build ready'
                        : 'Connected'
                      : 'Needs setup'}
                </span>
              </span>
            </div>
            {configQuery.data && (
              <GithubProviderPanel workspaceId={workspaceId} siteId={siteId} embedded />
            )}
          </section>

          <section className="arcops-v1-section-block" aria-labelledby="conn-gsc-title">
            <div className="arcops-v1-section-head">
              <div>
                <h2 id="conn-gsc-title">Google Search Console</h2>
                <p>
                  Used for daily opportunity discovery, query/page CTR baselines, and 28-day
                  post-release observation.
                </p>
              </div>
              <span
                className="arcops-v1-conn-status-pill"
                data-status={gscReady ? 'ready' : 'attention'}
              >
                <i />
                <span>{gsc.isPending ? 'Checking…' : gscReady ? 'Connected' : 'Needs setup'}</span>
              </span>
            </div>
            {configQuery.data && (
              <GscProviderPanel
                workspaceId={workspaceId}
                siteId={siteId}
                site={configQuery.data.site}
                embedded
              />
            )}
          </section>

          <section className="arcops-v1-section-block" aria-labelledby="conn-email-title">
            <div className="arcops-v1-section-head">
              <div>
                <h2 id="conn-email-title">
                  Business Email ({productDomain ? `support@${productDomain}` : 'Product mailbox'})
                </h2>
                <p>
                  Configure inbound and outbound product email to receive customer support threads,
                  manage sender rules, and handle replies in Inbox.
                </p>
              </div>
            </div>
            {configQuery.data && (
              <EmailProviderPanel
                workspaceId={workspaceId}
                siteId={siteId}
                site={configQuery.data.site}
                emailView={emailView}
                onEmailViewChange={setEmailView}
              />
            )}
          </section>

          <section className="arcops-v1-section-block" aria-labelledby="conn-telegram-title">
            <div className="arcops-v1-section-head">
              <div>
                <h2 id="conn-telegram-title">Telegram Support Bot</h2>
                <p>
                  Connect a Telegram bot to receive DMs and public group support threads inside the
                  Unified Inbox with outbound PII safety checks.
                </p>
              </div>
            </div>
            {siteId > 0 && (
              <TelegramSettings
                workspaceId={workspaceId}
                siteId={siteId}
                siteDomain={productDomain}
              />
            )}
          </section>

          <section className="arcops-v1-section-block" aria-labelledby="conn-payments-title">
            <div className="arcops-v1-section-head">
              <div>
                <h2 id="conn-payments-title">Payments & Revenue Push</h2>
                <p>
                  Configure Stripe bindings, multi-product metadata.app isolation aliases, and
                  canonical webhook/ingest endpoints for OxaPay, Waffo, Paddle, and custom
                  checkouts.
                </p>
              </div>
            </div>
            {configQuery.data && (
              <StripeProviderPanel
                workspaceId={workspaceId}
                siteId={siteId}
                site={configQuery.data.site}
                embedded
              />
            )}
          </section>
        </>
      )}

      {/* 2. Product: Subscription & Billing */}
      {activeTab === 'billing' && (
        <section className="arcops-v1-section-block" aria-label="Subscription and billing">
          <BillingView
            workspaceId={workspaceId}
            siteId={siteId}
            canManage={canManage}
            returnState={billingReturnState}
          />
        </section>
      )}

      {/* 3. Product: Product Details (Identity, Pause Mika, Archive Product) */}
      {activeTab === 'product' && (
        <>
          <section className="arcops-v1-section-block" aria-labelledby="prod-identity-title">
            <div className="arcops-v1-section-head">
              <div>
                <h2 id="prod-identity-title">Product identity</h2>
                <p>The product name and primary domain bound to this workspace.</p>
              </div>
            </div>
            <div className="arcops-v1-tier-card">
              <div className="arcops-v1-product-identity-row">
                <SiteMark
                  name={productName}
                  domain={productDomain}
                  logoUrl={productLogoUrl}
                  size="large"
                />
                <dl className="arcops-v1-product-identity-dl">
                  <div>
                    <dt>Product name</dt>
                    <dd>{productName}</dd>
                  </div>
                  <div>
                    <dt>Primary domain</dt>
                    <dd>{productDomain || '—'}</dd>
                  </div>
                </dl>
              </div>
            </div>
          </section>

          {configQuery.data && (
            <section className="arcops-v1-section-block" aria-labelledby="prod-archive-title">
              <div className="arcops-v1-section-head">
                <div>
                  <h2 id="prod-archive-title">Lifecycle</h2>
                  <p>Hide this product from active workspace views without deleting its history.</p>
                </div>
              </div>
              <div className="arcops-v1-tier-card arcops-v1-danger-card">
                <div className="arcops-v1-pause-settings-row">
                  <div>
                    <strong>
                      {configQuery.data.site.archived_at
                        ? 'This product is archived'
                        : 'Archive this product'}
                    </strong>
                    <p>
                      Hide {productName} from active workspace views without deleting its history or
                      Search Console data.
                    </p>
                  </div>
                  <Button
                    variant={configQuery.data.site.archived_at ? 'secondary' : 'destructive'}
                    size="sm"
                    type="button"
                    loading={archiveSite.isPending}
                    onClick={() => setShowArchiveConfirm(true)}
                  >
                    {configQuery.data.site.archived_at ? 'Restore product' : 'Archive product'}
                  </Button>
                </div>
              </div>
            </section>
          )}

          {showArchiveConfirm && configQuery.data && (
            <SettingsDialog
              title={configQuery.data.site.archived_at ? 'Restore product' : 'Archive product'}
              onClose={() => !archiveSite.isPending && setShowArchiveConfirm(false)}
            >
              <div className="settings-confirm">
                <p>
                  <strong>{productName}</strong>
                  {configQuery.data.site.archived_at
                    ? ' will return to active workspace views.'
                    : ' will be hidden from active workspace views. Its data will be retained.'}
                </p>
                <div className="settings-dialog-actions">
                  <Button
                    variant="secondary"
                    type="button"
                    disabled={archiveSite.isPending}
                    onClick={() => setShowArchiveConfirm(false)}
                  >
                    Cancel
                  </Button>
                  <Button
                    variant={configQuery.data.site.archived_at ? 'primary' : 'destructive'}
                    type="button"
                    loading={archiveSite.isPending}
                    onClick={() => archiveSite.mutate(!configQuery.data!.site.archived_at)}
                  >
                    {configQuery.data.site.archived_at ? 'Restore product' : 'Archive product'}
                  </Button>
                </div>
              </div>
            </SettingsDialog>
          )}
        </>
      )}
    </V1SecondaryNavLayout>
  );
}
