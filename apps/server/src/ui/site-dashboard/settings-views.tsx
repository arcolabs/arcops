import { useEffect, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation } from '@tanstack/react-router';
import { Button } from '@cloudflare/kumo/components/button';
import { Empty } from '@cloudflare/kumo/components/empty';
import { LayerCard } from '@cloudflare/kumo/components/layer-card';
import {
  CaretDownIcon,
  ChatCircleTextIcon,
  EnvelopeSimpleIcon,
  GithubLogoIcon,
  PaperPlaneTiltIcon,
} from '@phosphor-icons/react';
import { BsBing } from 'react-icons/bs';
import { SiDiscord, SiGooglesearchconsole, SiStripe } from 'react-icons/si';

import { IntegrationStatus } from '@/ui/integration-status';
import { IntegrationProviderDetailSkeleton } from '@/ui/loading-states';
import { ArcopsMark } from '@/ui/logo';
import {
  siteIntegrationProviderLabel,
  type SiteIntegrationProvider,
} from '@/ui/site-integration-nav';
import { useWorkspaceRoute } from '@/ui/workspace-route';
import {
  siteConfigQueryOptions,
  githubSiteBindingQueryOptions,
  siteBingDoctorQueryOptions,
  siteGscDoctorQueryOptions,
  siteIntegrationReadbackQueryOptions,
  siteStripeDoctorQueryOptions,
  siteDiscordBotsQueryOptions,
  siteTelegramBotsQueryOptions,
  siteWebWidgetQueryOptions,
  siteYandexDoctorQueryOptions,
  sitesQueryOptions,
} from '@/ui/query-options';

import { BingProviderPanel } from './integrations/bing-panel';
import { EmailProviderPanel, type EmailIntegrationView } from './integrations/email-panel';
import { GithubProviderPanel } from './integrations/github-panel';
import { GscProviderPanel } from './integrations/gsc-panel';
import { StripeProviderPanel } from './integrations/stripe-panel';
import { TrackerProviderPanel } from './integrations/tracker-panel';
import { YandexProviderPanel } from './integrations/yandex-panel';
import { DiscordSettings } from './discord-settings';
import { TelegramSettings } from './telegram-settings';
import { WebWidgetSettings } from './web-widget-settings';

export { SiteSettingsDashboard } from './site-settings';
export type { EmailIntegrationView } from './integrations/email-panel';

type SiteIntegrationCatalogItem = {
  id: string;
  title: string;
  /** The capability this provider unlocks, shown when no resource is bound. */
  capability: string;
  /** The bound resource line shown when connected (e.g. the repository). */
  detail: string | null;
  icon: ReactNode;
  connected: boolean;
  attention: boolean;
  pending: boolean;
  failed: boolean;
  href: string;
  /** Standalone providers (email) keep their own page: the row links out
   * instead of expanding an embedded panel. */
  standalone?: boolean;
};

/** Product integrations is the single journey surface: capability rows grouped
 * by growth-loop stage. Account management lives behind each card's Manage
 * action, which lands on the workspace-level provider back-office. */
export function SiteIntegrationsOverview({
  workspaceId,
  siteId,
}: {
  workspaceId: string;
  siteId: number;
}) {
  const route = useWorkspaceRoute();
  const gscDoctor = useQuery({
    ...siteGscDoctorQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId),
  });
  const bingDoctor = useQuery({
    ...siteBingDoctorQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId),
  });
  const yandexDoctor = useQuery({
    ...siteYandexDoctorQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId),
  });
  const integrationReadback = useQuery({
    ...siteIntegrationReadbackQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId),
  });
  const stripeDoctor = useQuery({
    ...siteStripeDoctorQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId),
  });
  const telegramBots = useQuery({
    ...siteTelegramBotsQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId > 0),
  });
  const discordBots = useQuery({
    ...siteDiscordBotsQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId > 0),
  });
  const webWidget = useQuery({
    ...siteWebWidgetQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId > 0),
  });
  const siteInventory = useQuery({
    ...sitesQueryOptions(workspaceId, false),
    enabled: Boolean(workspaceId),
  });
  const siteOverview = siteInventory.data?.sites.find((candidate) => candidate.id === siteId);
  const gscGrantCheck = gscDoctor.data?.checks.find((check) => check.code === 'grant_validity');
  const gscReady =
    gscDoctor.data?.effective_route.status === 'pass' && gscGrantCheck?.status === 'pass';
  const gscConnected = Boolean(gscDoctor.data && gscDoctor.data.effective_route.source !== 'none');
  const bingConnected = Boolean(
    bingDoctor.data && bingDoctor.data.effective_route.source !== 'none',
  );
  const yandexConnected = Boolean(
    yandexDoctor.data && yandexDoctor.data.effective_route.source !== 'none',
  );
  const githubReadback = integrationReadback.data?.items.find((item) => item.provider === 'github');
  const gitConnected = Boolean(githubReadback && githubReadback.binding_status !== 'unconfigured');
  const githubBinding = useQuery(githubSiteBindingQueryOptions(workspaceId, siteId));
  const githubRepository = gitConnected
    ? (githubBinding.data?.binding?.repository.full_name ?? null)
    : null;
  const trackerConnected = Boolean(siteOverview?.last_event_at);
  const stripeConnected = Boolean(
    stripeDoctor.data && stripeDoctor.data.effective_route.source !== 'none',
  );
  const emailReadbackItems = (integrationReadback.data?.items ?? []).filter(
    (item) => item.provider === 'email',
  );
  const emailConnected = emailReadbackItems.some(
    (item) =>
      item.binding_status === 'active' ||
      item.effective_route.status === 'active' ||
      item.effective_route.status === 'observed',
  );
  const emailAttention = emailReadbackItems.some(
    (item) =>
      ['reconnect_required', 'error', 'disconnecting', 'revocation_failed'].includes(
        item.grant_status,
      ) ||
      item.binding_status === 'error' ||
      item.effective_route.status === 'attention' ||
      item.health.status === 'fail',
  );
  const telegramBotRows = telegramBots.data?.bots ?? [];
  const telegramActiveBot = telegramBotRows.find((b) => b.status === 'active');
  const telegramConnected = Boolean(telegramActiveBot);
  const telegramAttention = telegramBotRows.some((b) => b.status === 'error');
  const telegramDetail = telegramActiveBot?.bot_username
    ? `@${telegramActiveBot.bot_username}`
    : telegramBotRows[0]?.bot_username
      ? `@${telegramBotRows[0].bot_username} (${telegramBotRows[0].status})`
      : null;
  const discordBotRows = discordBots.data?.bots ?? [];
  const discordActiveBot = discordBotRows.find((b) => b.status === 'active');
  const discordConnected = Boolean(discordActiveBot);
  const discordAttention = discordBotRows.some((b) => b.status === 'error');
  const discordDetail = discordActiveBot?.bot_username
    ? `@${discordActiveBot.bot_username}`
    : discordBotRows[0]?.bot_username
      ? `@${discordBotRows[0].bot_username} (${discordBotRows[0].status})`
      : null;
  const integrationHref = (provider: SiteIntegrationProvider) =>
    route.path(`/sites/${siteId}/integrations/${provider}`);

  // One-page model: provider rows expand in place and host the provider's
  // workbench panel. Deep links (/integrations/$provider) redirect here with
  // ?provider= pre-expanded.
  const location = useLocation();
  const [expandedProvider, setExpandedProvider] = useState<string | null>(null);
  useEffect(() => {
    const provider = new URLSearchParams(location.searchStr).get('provider');
    setExpandedProvider(provider);
  }, [location.searchStr]);
  const toggleProvider = (id: string) => {
    const next = expandedProvider === id ? null : id;
    setExpandedProvider(next);
    const params = new URLSearchParams(window.location.search);
    if (next) params.set('provider', id);
    else params.delete('provider');
    const search = params.toString();
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${search ? `?${search}` : ''}`,
    );
  };
  const config = useQuery({
    ...siteConfigQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && expandedProvider),
  });
  const renderExpandedPanel = (id: string) => {
    if (id === 'github')
      return <GithubProviderPanel workspaceId={workspaceId} siteId={siteId} embedded />;
    if (id === 'bing-webmaster')
      return (
        <BingProviderPanel
          workspaceId={workspaceId}
          siteId={siteId}
          siteDomain={config.data?.site.domain ?? ''}
          embedded
        />
      );
    if (id === 'yandex-webmaster')
      return (
        <YandexProviderPanel
          workspaceId={workspaceId}
          siteId={siteId}
          siteDomain={config.data?.site.domain ?? ''}
          embedded
        />
      );
    if (!config.data) {
      return (
        <div aria-busy="true">
          <span className="skeleton" />
          <span className="skeleton" />
        </div>
      );
    }
    if (id === 'google-search-console')
      return (
        <GscProviderPanel
          workspaceId={workspaceId}
          siteId={siteId}
          site={config.data.site}
          embedded
        />
      );
    if (id === 'arcops-tracker')
      return (
        <TrackerProviderPanel
          workspaceId={workspaceId}
          siteId={siteId}
          site={config.data.site}
          embedded
        />
      );
    if (id === 'stripe')
      return (
        <StripeProviderPanel
          workspaceId={workspaceId}
          siteId={siteId}
          site={config.data.site}
          embedded
        />
      );
    if (id === 'telegram')
      return (
        <TelegramSettings
          workspaceId={workspaceId}
          siteId={siteId}
          siteDomain={config.data.site.domain}
        />
      );
    if (id === 'discord')
      return (
        <DiscordSettings
          key={siteId}
          workspaceId={workspaceId}
          siteId={siteId}
          siteDomain={config.data.site.domain}
        />
      );
    if (id === 'web-widget')
      return (
        <WebWidgetSettings
          key={siteId}
          workspaceId={workspaceId}
          siteId={siteId}
          siteDomain={config.data.site.domain}
        />
      );
    return null;
  };

  const catalogItems: SiteIntegrationCatalogItem[] = [
    {
      id: 'github',
      title: siteIntegrationProviderLabel('github'),
      capability: 'Ship page changes to production',
      detail: githubRepository,
      icon: <GithubLogoIcon aria-hidden="true" />,
      connected: gitConnected,
      attention: gitConnected && githubReadback?.effective_route.status !== 'active',
      pending: integrationReadback.isPending,
      failed: integrationReadback.isError,
      href: integrationHref('github'),
    },
    {
      id: 'google-search-console',
      title: siteIntegrationProviderLabel('google-search-console'),
      capability: 'Search demand and indexing evidence',
      detail: null,
      icon: <SiGooglesearchconsole className="arcops-brand-mark-google" aria-hidden="true" />,
      connected: gscConnected,
      attention: gscConnected && !gscReady,
      pending: gscDoctor.isPending,
      failed: gscDoctor.isError,
      href: integrationHref('google-search-console'),
    },
    {
      id: 'bing-webmaster',
      title: siteIntegrationProviderLabel('bing-webmaster'),
      capability: 'Secondary search evidence',
      detail: null,
      icon: <BsBing className="arcops-brand-mark-bing" aria-hidden="true" />,
      connected: bingConnected,
      attention: bingConnected && bingDoctor.data?.aggregate !== 'ready',
      pending: bingDoctor.isPending,
      failed: bingDoctor.isError,
      href: integrationHref('bing-webmaster'),
    },
    {
      id: 'yandex-webmaster',
      title: siteIntegrationProviderLabel('yandex-webmaster'),
      capability: 'Yandex search & SQI evidence',
      detail: null,
      icon: (
        <img
          src="/brand/providers/yandex.svg"
          alt=""
          className="arcops-brand-image"
          width={18}
          height={18}
        />
      ),
      connected: yandexConnected,
      attention: yandexConnected && yandexDoctor.data?.aggregate !== 'ready',
      pending: yandexDoctor.isPending,
      failed: yandexDoctor.isError,
      href: integrationHref('yandex-webmaster'),
    },
    {
      id: 'arcops-tracker',
      title: siteIntegrationProviderLabel('arcops-tracker'),
      capability: 'First-party landing and attribution evidence',
      detail: null,
      icon: <ArcopsMark className="arcops-brand-image" />,
      connected: trackerConnected,
      attention: trackerConnected && Boolean(siteOverview?.is_stale),
      pending: siteInventory.isPending,
      failed: siteInventory.isError,
      href: integrationHref('arcops-tracker'),
    },
    {
      id: 'email',
      title: siteIntegrationProviderLabel('email'),
      capability: 'Customer email sending and receiving',
      detail: null,
      icon: <EnvelopeSimpleIcon aria-hidden="true" />,
      connected: emailConnected,
      attention: emailAttention,
      pending: integrationReadback.isPending,
      failed: integrationReadback.isError,
      href: integrationHref('email'),
      standalone: true,
    },
    {
      id: 'telegram',
      title: siteIntegrationProviderLabel('telegram'),
      capability: 'Customer DMs and public group support in Unified Inbox',
      detail: telegramDetail,
      icon: <PaperPlaneTiltIcon aria-hidden="true" />,
      connected: telegramConnected,
      attention: telegramAttention,
      pending: telegramBots.isPending,
      failed: telegramBots.isError,
      href: integrationHref('telegram'),
    },
    {
      id: 'discord',
      title: siteIntegrationProviderLabel('discord'),
      capability: 'Tickets, forum/public channels, auto-threading, and moderation',
      detail: discordDetail,
      icon: <SiDiscord aria-hidden="true" />,
      connected: discordConnected,
      attention: discordAttention,
      pending: discordBots.isPending,
      failed: discordBots.isError,
      href: integrationHref('discord'),
    },
    {
      id: 'web-widget',
      title: siteIntegrationProviderLabel('web-widget'),
      capability: 'Embeddable in-app support chat with verified HMAC identity',
      detail: webWidget.data?.widget.enabled ? webWidget.data.widget.publicKey : null,
      icon: <ChatCircleTextIcon aria-hidden="true" />,
      connected: Boolean(webWidget.data?.widget.enabled),
      attention: false,
      pending: webWidget.isPending,
      failed: webWidget.isError,
      href: integrationHref('web-widget'),
    },
    {
      id: 'stripe',
      title: siteIntegrationProviderLabel('stripe'),
      capability: 'Revenue evidence tied to growth',
      detail: null,
      icon: <SiStripe className="arcops-brand-mark-stripe" aria-hidden="true" />,
      connected: stripeConnected,
      attention:
        stripeConnected &&
        Boolean(stripeDoctor.data?.checks.some((check) => check.status === 'fail')),
      pending: stripeDoctor.isPending,
      failed: stripeDoctor.isError,
      href: integrationHref('stripe'),
    },
  ];
  const byIds = (ids: readonly string[]) => catalogItems.filter((item) => ids.includes(item.id));
  const catalogGroups = [
    { label: 'Execution', items: byIds(['github']) },
    {
      label: 'Evidence',
      items: byIds([
        'google-search-console',
        'bing-webmaster',
        'yandex-webmaster',
        'arcops-tracker',
      ]),
    },
    { label: 'Communication', items: byIds(['email', 'telegram', 'discord', 'web-widget']) },
    { label: 'Revenue', items: byIds(['stripe']) },
  ];
  const attentionCount = catalogItems.filter((item) => item.attention).length;
  const overviewErrors = [
    gscDoctor.error,
    bingDoctor.error,
    integrationReadback.error,
    stripeDoctor.error,
    siteInventory.error,
  ].filter((error): error is Error => Boolean(error));
  return (
    <div className="arcops-kumo-content arcops-site-integration-overview">
      {overviewErrors.length > 0 && (
        <div className="dashboard-diagnostic" role="status">
          <strong>Some checks are incomplete.</strong>
          <span>{overviewErrors[0].message}</span>
        </div>
      )}
      {attentionCount > 0 && overviewErrors.length === 0 && (
        <div className="dashboard-diagnostic" role="status">
          <strong>
            {attentionCount} integration{attentionCount === 1 ? '' : 's'} need attention.
          </strong>
          <span>Open the affected provider to review its product binding or runtime health.</span>
        </div>
      )}

      {catalogGroups.map((group) => (
        <section
          className="arcops-site-integration-section"
          aria-label={group.label}
          key={group.label}
        >
          <header className="arcops-site-integration-section-heading">
            <h2>{group.label}</h2>
          </header>
          <div className="arcops-integration-rows">
            {group.items.map((item) => {
              const rowBody = (
                <>
                  <span className="arcops-integration-row-icon" aria-hidden="true">
                    {item.icon}
                  </span>
                  <span className="arcops-integration-row-main">
                    <strong>{item.title}</strong>
                    <span>{item.connected && item.detail ? item.detail : item.capability}</span>
                  </span>
                  {item.pending ? (
                    <span className="skeleton arcops-integration-row-status-loading" aria-hidden />
                  ) : item.attention ? (
                    <IntegrationStatus variant="warning" label="Needs attention" />
                  ) : item.connected ? (
                    <IntegrationStatus variant="success" label="Live" />
                  ) : item.failed ? (
                    <IntegrationStatus variant="warning" label="Unavailable" />
                  ) : (
                    <span className="arcops-integration-row-cta">Connect</span>
                  )}
                </>
              );
              if (item.standalone) {
                return (
                  <div className="arcops-integration-expandable" key={item.id}>
                    <Link
                      className="arcops-integration-row"
                      data-attention={item.attention || undefined}
                      to={item.href}
                    >
                      {rowBody}
                    </Link>
                  </div>
                );
              }
              const expanded = expandedProvider === item.id;
              return (
                <div
                  className="arcops-integration-expandable"
                  data-expanded={expanded || undefined}
                  key={item.id}
                >
                  <button
                    type="button"
                    className="arcops-integration-row"
                    data-attention={item.attention || undefined}
                    aria-expanded={expanded}
                    onClick={() => toggleProvider(item.id)}
                  >
                    {rowBody}
                    <CaretDownIcon className="arcops-integration-row-caret" aria-hidden="true" />
                  </button>
                  {expanded && (
                    <div className="arcops-integration-row-body">
                      {renderExpandedPanel(item.id)}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}

export function IntegrationsDashboard({
  workspaceId,
  siteId,
  provider,
  emailView = 'overview',
  onEmailViewChange,
}: {
  workspaceId: string;
  siteId: number;
  provider: SiteIntegrationProvider;
  emailView?: EmailIntegrationView;
  onEmailViewChange?: (view: EmailIntegrationView) => void;
}) {
  const config = useQuery({
    ...siteConfigQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId),
  });

  if (config.isPending) {
    return (
      <div
        className="arcops-kumo-content arcops-integration-provider-page"
        aria-label="Loading integration"
        aria-busy="true"
      >
        <IntegrationProviderDetailSkeleton />
      </div>
    );
  }
  if (config.isError) {
    return (
      <div className="arcops-kumo-content arcops-integration-provider-page" role="alert">
        <LayerCard className="arcops-integration-card">
          <Empty
            size="sm"
            title="Integrations are unavailable"
            description={config.error.message}
            contents={<Button onClick={() => void config.refetch()}>Try again</Button>}
          />
        </LayerCard>
      </div>
    );
  }
  const site = config.data.site;
  if (provider === 'stripe') {
    return <StripeProviderPanel workspaceId={workspaceId} siteId={siteId} site={site} />;
  }
  if (provider === 'google-search-console') {
    return <GscProviderPanel workspaceId={workspaceId} siteId={siteId} site={site} />;
  }
  if (provider === 'bing-webmaster') {
    return <BingProviderPanel workspaceId={workspaceId} siteId={siteId} siteDomain={site.domain} />;
  }
  if (provider === 'yandex-webmaster') {
    return (
      <YandexProviderPanel workspaceId={workspaceId} siteId={siteId} siteDomain={site.domain} />
    );
  }
  if (provider === 'github') {
    return <GithubProviderPanel workspaceId={workspaceId} siteId={siteId} />;
  }
  if (provider === 'arcops-tracker') {
    return <TrackerProviderPanel workspaceId={workspaceId} siteId={siteId} site={site} />;
  }
  if (provider === 'email') {
    return (
      <EmailProviderPanel
        workspaceId={workspaceId}
        siteId={siteId}
        site={site}
        emailView={emailView}
        onEmailViewChange={onEmailViewChange}
      />
    );
  }
  return (
    <div className="arcops-kumo-content arcops-integration-provider-page">
      <div className="arcops-integration-detail" />
    </div>
  );
}
