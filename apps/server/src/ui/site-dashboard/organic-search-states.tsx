import { BsBing } from 'react-icons/bs';
import { SiGooglesearchconsole } from 'react-icons/si';

import { DashboardPanel } from '@/ui/dashboard';
import type { SiteOrganicSearchProvider } from '@/ui/site-navigation';
import { useWorkspaceRoute } from '@/ui/workspace-route';

const PROVIDER_COPY = {
  google: {
    name: 'Google Search Console',
    binding: 'Workspace Google account → Product Search Console property',
    href: 'google-search-console',
  },
  bing: {
    name: 'Bing Webmaster Tools',
    binding: 'Workspace Bing API key → Product verified site',
    href: 'bing-webmaster',
  },
  yandex: {
    name: 'Yandex Webmaster',
    binding: 'Workspace Yandex OAuth token → Product verified host',
    href: 'yandex-webmaster',
  },
} as const;

export function OrganicSearchLoading({
  provider = 'google',
  showStatus = true,
}: {
  provider?: SiteOrganicSearchProvider;
  showStatus?: boolean;
}) {
  const providerName = PROVIDER_COPY[provider].name;
  return (
    <section
      className="organic-search-loading"
      aria-label={`Loading ${providerName} data`}
      aria-busy="true"
    >
      {showStatus && (
        <div className="gsc-status-line" aria-hidden="true">
          <div className="skeleton organic-search-loading-status-mark" />
          <div className="skeleton organic-search-loading-status-resource" />
          <span className="gsc-status-spacer" />
          <div className="skeleton organic-search-loading-status-detail" />
          <div className="skeleton organic-search-loading-status-action" />
        </div>
      )}

      <div className="dashboard-metrics" aria-hidden="true">
        {Array.from({ length: 4 }, (_, index) => (
          <section className="dashboard-metric arcops-dashboard-metric" key={index}>
            <div className="skeleton skeleton-label" />
            <div className="skeleton skeleton-value" />
            <div className="skeleton skeleton-detail" />
          </section>
        ))}
      </div>

      <DashboardPanel
        title={provider === 'google' ? 'Sitemap health' : 'Search health'}
        description={`Processing and issue status reported by ${providerName}.`}
      >
        <OrganicSearchHealthLoading />
      </DashboardPanel>

      <DashboardPanel
        title="Search performance"
        description={`Clicks and impressions reported by ${providerName}.`}
      >
        <div className="organic-search-loading-chart" aria-hidden="true">
          <div className="skeleton organic-search-loading-plot" />
          <div className="organic-search-loading-insights">
            <div className="skeleton skeleton-label" />
            <div className="skeleton skeleton-value" />
            <div className="skeleton skeleton-row" />
            <div className="skeleton skeleton-row" />
            <div className="skeleton skeleton-row skeleton-row-short" />
          </div>
        </div>
      </DashboardPanel>

      <DashboardPanel
        title="Search inventory"
        description="Queries and pages with the largest organic footprint."
      >
        <div className="organic-search-loading-table" aria-hidden="true">
          {Array.from({ length: 5 }, (_, index) => (
            <div className="organic-search-loading-table-row" key={index}>
              <div className="skeleton" />
              <div className="skeleton" />
              <div className="skeleton" />
              <div className="skeleton" />
            </div>
          ))}
        </div>
      </DashboardPanel>
    </section>
  );
}

export function OrganicSearchHealthLoading() {
  return (
    <div className="search-health-loading" aria-hidden="true">
      <div className="organic-search-loading-health-status">
        <div className="skeleton organic-search-loading-health-mark" />
        <div>
          <div className="skeleton skeleton-title" />
          <div className="skeleton skeleton-detail" />
        </div>
      </div>
      <div className="search-health-facts organic-search-loading-health-facts">
        {Array.from({ length: 4 }, (_, index) => (
          <div key={index}>
            <div className="skeleton skeleton-label" />
            <div className="skeleton skeleton-value" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function OrganicSearchSetupState({
  provider,
  siteId,
  title,
  body,
}: {
  provider: SiteOrganicSearchProvider;
  siteId: number;
  title: string;
  body: string;
}) {
  const route = useWorkspaceRoute();
  const copy = PROVIDER_COPY[provider];
  return (
    <section
      className="organic-search-setup"
      aria-labelledby={`organic-search-${provider}-setup-title`}
    >
      <div className="organic-search-setup-mark" aria-hidden="true">
        {provider === 'google' ? (
          <SiGooglesearchconsole className="arcops-brand-mark-google" />
        ) : provider === 'yandex' ? (
          <img
            src="/brand/providers/yandex.svg"
            alt=""
            className="arcops-brand-image"
            width={24}
            height={24}
          />
        ) : (
          <BsBing className="arcops-brand-mark-bing" />
        )}
      </div>
      <div className="organic-search-setup-copy">
        <span className="organic-search-setup-provider">{copy.name}</span>
        <h2 id={`organic-search-${provider}-setup-title`}>{title}</h2>
        <p>{body}</p>
        <div className="organic-search-setup-binding">
          <span>Connection path</span>
          <strong>{copy.binding}</strong>
        </div>
        <button
          type="button"
          className="panel-action-link organic-search-setup-action"
          onClick={() =>
            route.onOpenConnectAppsModal?.(
              provider === 'bing' ? 'bing' : provider === 'yandex' ? 'yandex' : 'gsc',
            )
          }
        >
          Configure {copy.name}
        </button>
      </div>
    </section>
  );
}
