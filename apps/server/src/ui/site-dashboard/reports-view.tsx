import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import {
  ArrowRightIcon,
  CaretDownIcon,
  ChartBarIcon,
  ChartLineUpIcon,
  CheckCircleIcon,
  CheckIcon,
  CurrencyDollarIcon,
  FunnelIcon,
  GlobeHemisphereWestIcon,
  LinkSimpleIcon,
  MagnifyingGlassIcon,
  MegaphoneIcon,
  SparkleIcon,
} from '@phosphor-icons/react';

import { AnalyticsRangePicker, type AnalyticsRange } from '@/ui/analytics-range';
import { DashboardMetric, DashboardPanel, PeriodBadge } from '@/ui/dashboard';
import { ArcopsEChart, trendAxisPointer, type ArcopsEChartOption } from '@/ui/echart';
import { formatCount, formatMoneyCents, formatPercent } from '@/ui/format';
import { SiteMark } from '@/ui/site-mark';
import type { SiteOrganicSearchProvider } from '@/ui/site-navigation';
import {
  siteAnalyticsQueryOptions,
  siteGscQueryOptions,
  siteRevenueJourneyQueryOptions,
  siteRevenueQueryOptions,
  sitesQueryOptions,
  type AnalyticsPayload,
  type GscPayload,
  type RevenuePayload,
} from '@/ui/query-options';
import { apiFetch } from '@/ui/query-request';
import { useWorkspaceRoute } from '@/ui/workspace-route';
import { AnalyticsView } from './analytics-view';
import { CampaignsView } from './campaigns-view';
import { FunnelsDashboard } from './funnels-view';
import { GscView } from './gsc-view';
import { RevenueDashboard } from './revenue-view';
import { siteAuthorityQueryOptions } from './authority-query';
import { AuthorityView } from './authority-view';
import {
  SeoAuditView,
  siteSeoAuditQueryKey,
  type SeoAuditFinding,
  type SeoAuditPayload,
} from './seo-audit-view';
import {
  ShareAnalyticsModal,
  siteShareLinksQueryKey,
  type ShareableSectionKey,
  type SiteShareLinkItem,
} from './share-analytics-modal';
import { V1SecondaryNavLayout, type V1SecondaryNavGroup } from './v1-secondary-nav';
import './v1-view.css';

export type AnalyticsSectionId =
  | 'overview'
  | 'audit'
  | 'traffic'
  | 'search'
  | 'authority'
  | 'campaigns'
  | 'funnels'
  | 'revenue';

export type SharedReportModeContext = {
  token: string;
  label: string;
  sections: ShareableSectionKey[];
  maskEmails: boolean;
  site: {
    id: number;
    name: string;
    domain: string;
    logo_url: string | null;
    has_gsc: boolean;
    has_stripe: boolean;
    last_event_at: string | null;
  };
  sites?: Array<{
    id: number;
    name: string;
    domain: string;
    logo_url: string | null;
    has_gsc: boolean;
    has_stripe: boolean;
    last_event_at: string | null;
  }>;
  shippedCards: Array<{
    uid: string;
    title: string;
    stage: 'observing' | 'done';
    completed_at: string | null;
    observation_started_at: string | null;
    updated_at: string;
  }>;
  onSelectSite?: (siteId: number) => void;
};

type OverviewMetricKey = 'search' | 'visitors' | 'conversion' | 'referrals' | 'revenue';

export function ReportsView({
  workspaceId,
  siteId,
  range,
  section: initialSection,
  provider = 'google',
  canManageWorkspace = false,
  sharedMode,
  onSectionChange,
  onProviderChange,
  onRangeChange,
  onOpenWork,
}: {
  workspaceId: string;
  siteId: number;
  range: AnalyticsRange;
  section?: AnalyticsSectionId;
  provider?: SiteOrganicSearchProvider;
  canManageWorkspace?: boolean;
  sharedMode?: SharedReportModeContext;
  onSectionChange?: (section: AnalyticsSectionId) => void;
  onProviderChange?: (provider: SiteOrganicSearchProvider) => void;
  onRangeChange?: (range: AnalyticsRange) => void;
  onOpenWork?: (workUid?: string) => void;
}) {
  const route = useWorkspaceRoute();
  const isShared = Boolean(sharedMode);
  const allowedSharedSections = useMemo(
    () => (sharedMode ? new Set<ShareableSectionKey>(sharedMode.sections) : null),
    [sharedMode],
  );
  const includeOverview = !allowedSharedSections || sharedMode!.sections.length >= 2;
  const includeAudit = !allowedSharedSections || allowedSharedSections.has('audit');
  const includeTraffic = !allowedSharedSections || allowedSharedSections.has('traffic');
  const includeSearch = !allowedSharedSections || allowedSharedSections.has('search');
  const includeAuthority = !allowedSharedSections || allowedSharedSections.has('authority');
  const includeCampaigns = !allowedSharedSections || allowedSharedSections.has('campaigns');
  const includeFunnels = !allowedSharedSections || allowedSharedSections.has('funnels');
  const includeRevenue = !allowedSharedSections || allowedSharedSections.has('revenue');

  const defaultSection: AnalyticsSectionId =
    isShared && sharedMode?.sections.includes('audit')
      ? 'audit'
      : includeOverview
        ? 'overview'
        : (sharedMode?.sections[0] ?? 'overview');

  const [sectionState, setSectionState] = useState<AnalyticsSectionId>(
    initialSection ?? defaultSection,
  );
  const rawSection = initialSection ?? sectionState;
  const section: AnalyticsSectionId =
    !includeOverview && rawSection === 'overview'
      ? defaultSection
      : allowedSharedSections &&
          rawSection !== 'overview' &&
          !allowedSharedSections.has(rawSection as ShareableSectionKey)
        ? defaultSection
        : rawSection;

  const setSection = (next: AnalyticsSectionId) => {
    setSectionState(next);
    onSectionChange?.(next);
  };
  const [searchProvider, setSearchProvider] = useState<SiteOrganicSearchProvider>(provider);
  const [trafficSource, setTrafficSource] = useState<'auto' | 'tracker' | 'ga4'>('auto');
  const [selectedProductId, setSelectedProductId] = useState<number>(siteId);
  const [productMenuOpen, setProductMenuOpen] = useState(false);
  const [shareModalOpen, setShareModalOpen] = useState(false);

  useEffect(() => {
    if (siteId > 0) setSelectedProductId(siteId);
  }, [siteId]);

  const sitesQuery = useQuery({
    ...sitesQueryOptions(workspaceId, false),
    enabled: Boolean(workspaceId && !isShared),
  });
  const allSites = useMemo(
    () =>
      isShared
        ? sharedMode?.sites && sharedMode.sites.length > 0
          ? sharedMode.sites
          : sharedMode?.site
            ? [sharedMode.site]
            : []
        : (sitesQuery.data?.sites ?? []).filter((s) => !s.archived_at),
    [isShared, sharedMode?.site, sharedMode?.sites, sitesQuery.data?.sites],
  );
  const activeSite =
    allSites.find((s) => s.id === selectedProductId) ??
    allSites.find((s) => s.id === siteId) ??
    sharedMode?.site ??
    allSites[0];
  const effectiveSiteId = activeSite?.id ?? siteId;

  const shareLinksQuery = useQuery({
    queryKey: siteShareLinksQueryKey(workspaceId, effectiveSiteId),
    queryFn: ({ signal }) =>
      apiFetch<{ links: SiteShareLinkItem[] }>(`/api/sites/${effectiveSiteId}/share-links`, {
        signal,
      }),
    enabled: Boolean(!isShared && workspaceId && effectiveSiteId > 0),
  });
  const activeShareLinksCount = shareLinksQuery.data?.links.length ?? 0;

  const gscQuery = useQuery({
    ...siteGscQueryOptions(workspaceId, effectiveSiteId, range),
    enabled: Boolean(workspaceId && effectiveSiteId && includeSearch),
  });
  const trafficQuery = useQuery({
    ...siteAnalyticsQueryOptions(
      workspaceId,
      effectiveSiteId,
      {},
      range,
      trafficSource === 'auto' ? undefined : trafficSource,
    ),
    enabled: Boolean(workspaceId && effectiveSiteId && includeTraffic),
  });
  const activeTrafficSource: 'tracker' | 'ga4' =
    trafficSource === 'auto'
      ? trafficQuery.data?.source === 'ga4'
        ? 'ga4'
        : 'tracker'
      : trafficSource;
  const revenueQuery = useQuery({
    ...siteRevenueQueryOptions(workspaceId, effectiveSiteId, range),
    enabled: Boolean(workspaceId && effectiveSiteId && includeRevenue),
  });

  const shippedCards = useMemo(() => {
    return sharedMode ? sharedMode.shippedCards : [];
  }, [sharedMode]);

  const trackerConnected = Boolean(activeSite?.last_event_at);
  const gscConnected = Boolean(activeSite?.has_gsc) || Boolean(gscQuery.data?.linked);
  const revenueJourneyQuery = useQuery({
    ...siteRevenueJourneyQueryOptions(workspaceId, effectiveSiteId, range),
    enabled: Boolean(workspaceId && effectiveSiteId && includeRevenue),
  });
  const recentPayments = (revenueJourneyQuery.data?.conversions ?? []).slice(0, 5).map((row) => ({
    id: row.id,
    customer_email: row.stripe_customer_email,
    first_source: row.utm_source || row.referrer_domain,
    amount_cents: row.amount,
  }));
  const stripeConnected =
    Boolean(activeSite?.has_stripe) || (revenueQuery.data?.revenue.gross_cents ?? 0) > 0;

  const navGroups = useMemo<V1SecondaryNavGroup<AnalyticsSectionId>[]>(() => {
    const groups: V1SecondaryNavGroup<AnalyticsSectionId>[] = [];
    if (includeOverview) {
      groups.push({
        label: 'Overview',
        items: [
          {
            id: 'overview',
            label: 'Overview',
            icon: <ChartBarIcon weight="regular" />,
          },
        ],
      });
    }
    const acquisitionItems: V1SecondaryNavGroup<AnalyticsSectionId>['items'] = [];
    if (includeAudit) {
      acquisitionItems.push({
        id: 'audit',
        label: 'SEO & Technical Audit',
        icon: <ChartLineUpIcon weight="regular" />,
      });
    }
    if (includeTraffic) {
      acquisitionItems.push({
        id: 'traffic',
        label: 'Traffic & Audience',
        icon: <GlobeHemisphereWestIcon weight="regular" />,
        statusDot: trackerConnected ? 'ready' : null,
      });
    }
    if (includeSearch) {
      acquisitionItems.push({
        id: 'search',
        label: 'Search Console',
        icon: <MagnifyingGlassIcon weight="regular" />,
        statusDot: gscConnected ? 'ready' : null,
      });
    }
    if (includeAuthority) {
      acquisitionItems.push({
        id: 'authority',
        label: 'Authority',
        icon: <LinkSimpleIcon weight="regular" />,
      });
    }
    if (includeCampaigns) {
      acquisitionItems.push({
        id: 'campaigns',
        label: 'Campaigns',
        icon: <MegaphoneIcon weight="regular" />,
      });
    }
    if (acquisitionItems.length > 0) {
      groups.push({
        label: 'Acquisition',
        items: acquisitionItems,
      });
    }
    const conversionItems: V1SecondaryNavGroup<AnalyticsSectionId>['items'] = [];
    if (includeFunnels) {
      conversionItems.push({
        id: 'funnels',
        label: 'Funnels',
        icon: <FunnelIcon weight="regular" />,
      });
    }
    if (includeRevenue) {
      conversionItems.push({
        id: 'revenue',
        label: 'Revenue',
        icon: <CurrencyDollarIcon weight="regular" />,
        statusDot: stripeConnected ? 'ready' : null,
      });
    }
    if (conversionItems.length > 0) {
      groups.push({
        label: 'Conversion',
        items: conversionItems,
      });
    }
    return groups;
  }, [
    gscConnected,
    includeAudit,
    includeAuthority,
    includeCampaigns,
    includeFunnels,
    includeOverview,
    includeRevenue,
    includeSearch,
    includeTraffic,
    stripeConnected,
    trackerConnected,
  ]);

  const hasAnalyticsOverview = includeSearch || includeTraffic || includeRevenue;
  const showPortfolioAuditOverview =
    (includeAudit && !hasAnalyticsOverview) ||
    (includeAuthority && !hasAnalyticsOverview) ||
    (isShared && allSites.length > 1 && includeAudit);
  const isMultiProductPortfolioOverview = section === 'overview' && isShared && allSites.length > 1;

  const headerTitle =
    section === 'overview'
      ? isMultiProductPortfolioOverview
        ? 'Portfolio Overview'
        : 'Business Overview'
      : section === 'audit'
        ? 'SEO & Technical Audit'
        : section === 'traffic'
          ? 'Traffic & Audience'
          : section === 'search'
            ? searchProvider === 'bing'
              ? 'Bing Webmaster Tools'
              : 'Google Search Console'
            : section === 'authority'
              ? 'Authority'
              : section === 'campaigns'
                ? 'UTM Campaigns'
                : section === 'funnels'
                  ? 'Conversion Funnels'
                  : 'Revenue & Attribution';

  const headerScope = isMultiProductPortfolioOverview
    ? `${allSites.length} products (${allSites.map((s) => s.name || s.domain).join(', ')})`
    : activeSite?.domain || activeSite?.name;

  return (
    <V1SecondaryNavLayout
      railTitle="Analytics"
      hideRail={isShared && !includeOverview && allSites.length <= 1}
      railHeader={
        isShared && allSites.length <= 1 ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 9,
              width: '100%',
              height: 36,
              padding: '0 10px',
              borderRadius: 10,
              border: '1px solid oklch(91% 0.004 260)',
              background: '#fff',
              color: 'oklch(16% 0.01 260)',
              fontSize: 13.5,
              fontWeight: 600,
              boxSizing: 'border-box',
            }}
          >
            <SiteMark
              name={activeSite?.name ?? 'Product'}
              domain={activeSite?.domain}
              logoUrl={activeSite?.logo_url}
              size="small"
            />
            <span
              style={{
                flex: 1,
                minWidth: 0,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {activeSite?.name || activeSite?.domain || 'Product'}
            </span>
          </div>
        ) : (
          <div style={{ position: 'relative', width: '100%' }}>
            <button
              type="button"
              onClick={() => setProductMenuOpen((prev) => !prev)}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 9,
                width: '100%',
                height: 36,
                padding: '0 10px',
                borderRadius: 10,
                border: '1px solid oklch(91% 0.004 260)',
                background: '#fff',
                color: 'oklch(16% 0.01 260)',
                font: 'inherit',
                fontSize: 13.5,
                fontWeight: 600,
                textAlign: 'left',
                cursor: 'pointer',
                boxShadow: '0 1px 2px oklch(0% 0 0 / 0.03)',
              }}
              aria-expanded={productMenuOpen}
              aria-label="Switch product"
            >
              <SiteMark
                name={activeSite?.name ?? 'Product'}
                domain={activeSite?.domain}
                logoUrl={activeSite?.logo_url}
                size="small"
              />
              <span
                style={{
                  flex: 1,
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {activeSite?.name || activeSite?.domain || 'Select product'}
              </span>
              <CaretDownIcon
                size={13}
                style={{
                  color: 'oklch(50% 0.01 260)',
                  flex: 'none',
                  transform: productMenuOpen ? 'rotate(180deg)' : undefined,
                  transition: 'transform 120ms ease',
                }}
              />
            </button>

            {productMenuOpen && allSites.length > 0 && (
              <>
                <div
                  style={{ position: 'fixed', inset: 0, zIndex: 35 }}
                  onClick={() => setProductMenuOpen(false)}
                />
                <div
                  role="menu"
                  style={{
                    position: 'absolute',
                    top: 'calc(100% + 6px)',
                    left: 0,
                    right: 0,
                    zIndex: 40,
                    padding: 5,
                    borderRadius: 12,
                    border: '1px solid oklch(90% 0.004 260)',
                    background: '#fff',
                    boxShadow: '0 10px 28px oklch(0% 0 0 / 0.1)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 2,
                  }}
                >
                  {allSites.map((s) => {
                    const selected = s.id === effectiveSiteId;
                    return (
                      <button
                        key={s.id}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setSelectedProductId(s.id);
                          setProductMenuOpen(false);
                          if (isShared) sharedMode?.onSelectSite?.(s.id);
                          else route.onSelectSite?.(s.id);
                        }}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          width: '100%',
                          padding: '7px 9px',
                          border: 0,
                          borderRadius: 8,
                          background: selected ? 'oklch(95.5% 0.003 260)' : 'transparent',
                          color: 'oklch(18% 0.01 260)',
                          font: 'inherit',
                          fontSize: 13,
                          fontWeight: selected ? 600 : 520,
                          textAlign: 'left',
                          cursor: 'pointer',
                        }}
                      >
                        <SiteMark
                          name={s.name}
                          domain={s.domain}
                          logoUrl={s.logo_url}
                          size="small"
                        />
                        <span
                          style={{
                            flex: 1,
                            minWidth: 0,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {s.name || s.domain}
                        </span>
                        {selected && (
                          <CheckIcon
                            size={13}
                            weight="bold"
                            style={{ color: 'oklch(20% 0.01 260)' }}
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              </>
            )}
          </div>
        )
      }
      railAriaLabel="Analytics navigation"
      groups={navGroups}
      activeId={section}
      onSelect={(id) => setSection(id as AnalyticsSectionId)}
      headerTitle={headerTitle}
      headerScope={headerScope}
      wide
      headerActions={
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
          {section === 'traffic' && (
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                padding: 2,
                borderRadius: 999,
                background: 'oklch(95.5% 0.003 260)',
              }}
            >
              {(['tracker', 'ga4'] as const).map((src) => {
                const active = activeTrafficSource === src;
                return (
                  <button
                    key={src}
                    type="button"
                    onClick={() => setTrafficSource(src)}
                    style={{
                      height: 24,
                      padding: '0 10px',
                      border: 0,
                      borderRadius: 999,
                      background: active ? '#fff' : 'transparent',
                      color: active ? 'oklch(16% 0.01 260)' : 'oklch(48% 0.01 260)',
                      font: 'inherit',
                      fontSize: 11.5,
                      fontWeight: active ? 600 : 520,
                      boxShadow: active ? '0 1px 2px oklch(0% 0 0 / 0.06)' : 'none',
                      cursor: 'pointer',
                    }}
                  >
                    {src === 'tracker' ? 'Tracker' : 'GA4'}
                  </button>
                );
              })}
            </div>
          )}

          {section === 'search' && (
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                padding: 2,
                borderRadius: 999,
                background: 'oklch(95.5% 0.003 260)',
              }}
            >
              {(['google', 'bing', 'yandex'] as const).map((prov) => {
                const active = searchProvider === prov;
                return (
                  <button
                    key={prov}
                    type="button"
                    onClick={() => {
                      setSearchProvider(prov);
                      onProviderChange?.(prov);
                    }}
                    style={{
                      height: 24,
                      padding: '0 10px',
                      border: 0,
                      borderRadius: 999,
                      background: active ? '#fff' : 'transparent',
                      color: active ? 'oklch(16% 0.01 260)' : 'oklch(48% 0.01 260)',
                      font: 'inherit',
                      fontSize: 11.5,
                      fontWeight: active ? 600 : 520,
                      boxShadow: active ? '0 1px 2px oklch(0% 0 0 / 0.06)' : 'none',
                      cursor: 'pointer',
                    }}
                  >
                    {prov === 'google' ? 'Google' : prov === 'bing' ? 'Bing' : 'Yandex'}
                  </button>
                );
              })}
            </div>
          )}

          {onRangeChange &&
            section !== 'authority' &&
            section !== 'audit' &&
            (section !== 'overview' || hasAnalyticsOverview) && (
              <AnalyticsRangePicker range={range} onChange={onRangeChange} />
            )}

          {!isShared && effectiveSiteId > 0 && (
            <button
              type="button"
              onClick={() => setShareModalOpen(true)}
              aria-label="Share analytics report"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                height: 30,
                padding: '0 12px',
                borderRadius: 999,
                border: '1px solid oklch(88% 0.004 260)',
                background: '#fff',
                color: 'oklch(18% 0.01 260)',
                font: 'inherit',
                fontSize: 12.5,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              <LinkSimpleIcon size={13.5} weight="bold" />
              <span>Share</span>
              {activeShareLinksCount > 0 && (
                <span
                  style={{
                    fontSize: 11,
                    padding: '0 6px',
                    borderRadius: 999,
                    background: 'oklch(94% 0.004 260)',
                    color: 'oklch(24% 0.01 260)',
                    fontWeight: 650,
                  }}
                >
                  {activeShareLinksCount}
                </span>
              )}
            </button>
          )}
        </div>
      }
    >
      {!isShared && effectiveSiteId > 0 && (
        <ShareAnalyticsModal
          open={shareModalOpen}
          onClose={() => setShareModalOpen(false)}
          workspaceId={workspaceId}
          siteId={effectiveSiteId}
          siteName={activeSite?.name || activeSite?.domain || 'Product'}
          currentRangePeriod={range.period}
        />
      )}

      {section === 'overview' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 22 }}>
          {showPortfolioAuditOverview && (
            <PortfolioAuditOverview
              workspaceId={workspaceId}
              allSites={allSites}
              activeSiteId={effectiveSiteId}
              includeAudit={includeAudit}
              includeAuthority={includeAuthority}
              onSelectProduct={(nextSiteId) => {
                setSelectedProductId(nextSiteId);
                if (isShared) sharedMode?.onSelectSite?.(nextSiteId);
                else route.onSelectSite?.(nextSiteId);
              }}
              onNavigateSection={setSection}
            />
          )}

          {hasAnalyticsOverview &&
            (gscQuery.isError && trafficQuery.isError && revenueQuery.isError ? (
              <div className="mika-mail-empty-pane" role="alert">
                <strong>Overview metrics are unavailable</strong>
                <p>Could not load search, traffic, and revenue metrics right now.</p>
                <button
                  type="button"
                  className="mika-mail-secondary-btn"
                  onClick={() => {
                    void gscQuery.refetch();
                    void trafficQuery.refetch();
                    void revenueQuery.refetch();
                  }}
                >
                  Try again
                </button>
              </div>
            ) : (
              <AnalyticsExecutiveOverview
                gsc={gscQuery.data}
                traffic={trafficQuery.data}
                revenue={revenueQuery.data}
                gscLoading={includeSearch && gscQuery.isPending}
                trafficLoading={includeTraffic && trafficQuery.isPending}
                revenueLoading={includeRevenue && revenueQuery.isPending}
                revenueJourneyLoading={includeRevenue && revenueJourneyQuery.isPending}
                gscConnected={gscConnected}
                trackerConnected={trackerConnected}
                stripeConnected={stripeConnected}
                includeSearch={includeSearch}
                includeTraffic={includeTraffic}
                includeRevenue={includeRevenue}
                readOnly={isShared}
                recentPayments={recentPayments}
                shippedCards={shippedCards}
                onNavigateSection={setSection}
                onOpenConnectApps={() => route.onOpenConnectAppsModal?.()}
                onOpenWork={isShared ? undefined : onOpenWork}
              />
            ))}
        </div>
      )}

      {section === 'audit' && (
        <section className="arcops-v1-section-block" aria-label="SEO and Technical Audit">
          <SeoAuditView workspaceId={workspaceId} siteId={effectiveSiteId} readOnly={isShared} />
        </section>
      )}

      {section === 'traffic' && (
        <section className="arcops-v1-section-block" aria-label="Traffic and audience">
          {!isShared &&
          activeTrafficSource === 'ga4' &&
          !trafficQuery.isPending &&
          trafficQuery.data?.ga4Configured === false ? (
            <UnconnectedAppCard
              iconSrc="/brand/providers/google-analytics.svg"
              title={`Connect Google Analytics 4 for ${activeSite?.name || 'this product'}`}
              description="Import historical visitors, channels, countries, and landing pages with 1-click Google OAuth."
              actionLabel="Connect Google Analytics 4"
              onAction={() => route.onOpenConnectAppsModal?.('ga4')}
            />
          ) : !isShared &&
            activeTrafficSource === 'tracker' &&
            !trafficQuery.isPending &&
            !trackerConnected &&
            (trafficQuery.data?.current?.visitors ?? 0) === 0 ? (
            <UnconnectedAppCard
              iconSrc="/brand/providers/google-analytics.svg"
              title={`Connect Analytics for ${activeSite?.name || 'this product'}`}
              description="Install the <2 KB Arcops tracker snippet on your product for live visitor journeys and payment attribution, or connect Google Analytics 4."
              actionLabel="Install Tracker"
              onAction={() => route.onNavigateSiteView(effectiveSiteId, 'settings')}
              secondaryActionLabel="Connect GA4"
              onSecondaryAction={() => route.onOpenConnectAppsModal?.('ga4')}
            />
          ) : (
            <AnalyticsView
              workspaceId={workspaceId}
              siteId={effectiveSiteId}
              range={range}
              source={trafficSource === 'auto' ? undefined : trafficSource}
              readOnly={isShared}
              includeRevenue={includeRevenue}
              trackerLastEventAtOverride={isShared ? activeSite?.last_event_at : undefined}
              onOpenConnections={
                isShared ? undefined : (prov) => route.onOpenConnectAppsModal?.(prov)
              }
            />
          )}
        </section>
      )}

      {section === 'search' && (
        <section className="arcops-v1-section-block" aria-label={headerTitle}>
          {!isShared && searchProvider === 'google' && !gscQuery.isPending && !gscConnected ? (
            <UnconnectedAppCard
              iconSrc="/brand/providers/google-search-console.svg"
              title={`Connect Google Search Console for ${activeSite?.name || 'this product'}`}
              description="Link your Search Console property to track organic clicks, impressions, keyword rankings, and indexed pages."
              actionLabel="Connect Search Console"
              onAction={() => route.onOpenConnectAppsModal?.('gsc')}
            />
          ) : (
            <GscView
              workspaceId={workspaceId}
              siteId={effectiveSiteId}
              range={range}
              provider={searchProvider}
              canManageWorkspace={isShared ? false : canManageWorkspace}
            />
          )}
        </section>
      )}

      {section === 'authority' && (
        <section className="arcops-v1-section-block" aria-label="Authority">
          <AuthorityView
            workspaceId={workspaceId}
            siteId={effectiveSiteId}
            readOnly={isShared}
            onOpenWork={isShared ? undefined : onOpenWork}
          />
        </section>
      )}

      {section === 'campaigns' && (
        <section className="arcops-v1-section-block" aria-label="UTM Campaigns">
          <CampaignsView
            workspaceId={workspaceId}
            siteId={effectiveSiteId}
            range={range}
            readOnly={isShared}
            includeRevenue={includeRevenue}
          />
        </section>
      )}

      {section === 'funnels' && (
        <section className="arcops-v1-section-block" aria-label="Conversion Funnels">
          <FunnelsDashboard
            workspaceId={workspaceId}
            siteId={effectiveSiteId}
            range={range}
            readOnly={isShared}
          />
        </section>
      )}

      {section === 'revenue' && (
        <section className="arcops-v1-section-block" aria-label="Revenue and attribution">
          {!isShared &&
          !revenueQuery.isPending &&
          !activeSite?.has_stripe &&
          !stripeConnected &&
          (revenueQuery.data?.mrr.active_subs ?? 0) === 0 ? (
            <UnconnectedAppCard
              iconSrc="/brand/providers/stripe.svg"
              title={`Connect Payments for ${activeSite?.name || 'this product'}`}
              description="Connect Stripe or Custom / Crypto Payments (OxaPay, Waffo, MoR) in Connect Apps to track net cash revenue, top-ups, MRR, and visitor-to-payment attribution."
              actionLabel="Connect Payments"
              onAction={() => route.onOpenConnectAppsModal?.('stripe')}
            />
          ) : (
            <RevenueDashboard
              workspaceId={workspaceId}
              siteId={effectiveSiteId}
              range={range}
              readOnly={isShared}
            />
          )}
        </section>
      )}
    </V1SecondaryNavLayout>
  );
}

function UnconnectedAppCard({
  iconSrc,
  title,
  description,
  actionLabel,
  onAction,
  secondaryActionLabel,
  onSecondaryAction,
}: {
  iconSrc: string;
  title: string;
  description: string;
  actionLabel: string;
  onAction: () => void;
  secondaryActionLabel?: string;
  onSecondaryAction?: () => void;
}) {
  return (
    <div
      style={{
        padding: '36px 28px',
        borderRadius: 16,
        border: '1px solid oklch(92% 0.003 260)',
        background: 'var(--surface)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        textAlign: 'center',
        gap: 10,
      }}
    >
      <img
        src={iconSrc}
        alt=""
        width={32}
        height={32}
        style={{ width: 32, height: 32, objectFit: 'contain', marginBottom: 4 }}
      />
      <strong style={{ fontSize: 15, color: 'oklch(18% 0.01 260)' }}>{title}</strong>
      <p
        style={{
          margin: 0,
          maxWidth: 460,
          fontSize: 13,
          lineHeight: 1.5,
          color: 'oklch(48% 0.01 260)',
        }}
      >
        {description}
      </p>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}>
        <button
          type="button"
          onClick={onAction}
          style={{
            height: 34,
            padding: '0 16px',
            borderRadius: 999,
            border: 0,
            background: '#18181b',
            color: '#fff',
            font: 'inherit',
            fontSize: 12.5,
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          {actionLabel}
        </button>
        {secondaryActionLabel && onSecondaryAction && (
          <button
            type="button"
            onClick={onSecondaryAction}
            style={{
              height: 34,
              padding: '0 16px',
              borderRadius: 999,
              border: '1px solid oklch(88% 0.004 260)',
              background: '#fff',
              color: 'oklch(20% 0.01 260)',
              font: 'inherit',
              fontSize: 12.5,
              fontWeight: 560,
              cursor: 'pointer',
            }}
          >
            {secondaryActionLabel}
          </button>
        )}
      </div>
    </div>
  );
}

function formatShortDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function AnalyticsExecutiveOverview({
  gsc,
  traffic,
  revenue,
  gscLoading = false,
  trafficLoading = false,
  revenueLoading = false,
  revenueJourneyLoading = false,
  gscConnected,
  trackerConnected,
  stripeConnected,
  includeSearch = true,
  includeTraffic = true,
  includeRevenue = true,
  readOnly = false,
  recentPayments,
  shippedCards,
  onNavigateSection,
  onOpenConnectApps,
  onOpenWork,
}: {
  gsc: GscPayload | undefined;
  traffic: AnalyticsPayload | undefined;
  revenue: RevenuePayload | undefined;
  gscLoading?: boolean;
  trafficLoading?: boolean;
  revenueLoading?: boolean;
  revenueJourneyLoading?: boolean;
  gscConnected: boolean;
  trackerConnected: boolean;
  stripeConnected: boolean;
  includeSearch?: boolean;
  includeTraffic?: boolean;
  includeRevenue?: boolean;
  readOnly?: boolean;
  recentPayments: Array<{
    id: number;
    customer_email: string | null;
    first_source: string | null;
    amount_cents: number;
  }>;
  shippedCards: SharedReportModeContext['shippedCards'];
  onNavigateSection: (section: AnalyticsSectionId) => void;
  onOpenConnectApps: () => void;
  onOpenWork?: (workUid?: string) => void;
}) {
  const defaultMetric: OverviewMetricKey = includeSearch
    ? 'search'
    : includeTraffic
      ? 'visitors'
      : 'revenue';
  const [activeMetricState, setActiveMetric] = useState<OverviewMetricKey>(defaultMetric);
  const activeMetric: OverviewMetricKey =
    (activeMetricState === 'search' && !includeSearch) ||
    ((activeMetricState === 'visitors' ||
      activeMetricState === 'conversion' ||
      activeMetricState === 'referrals') &&
      !includeTraffic) ||
    (activeMetricState === 'revenue' && !includeRevenue)
      ? defaultMetric
      : activeMetricState;
  const activeChartLoading =
    activeMetric === 'search'
      ? gscLoading
      : activeMetric === 'revenue'
        ? revenueLoading
        : trafficLoading;

  const searchClicks = gsc?.totals?.clicks ?? 0;
  const searchImpressions = gsc?.totals?.impressions ?? 0;
  const visitors = traffic?.current?.visitors ?? 0;
  const pageviews = traffic?.current?.pageViews ?? 0;
  const conversionRate = traffic?.conversions?.totals?.conversionRate ?? 0;
  const netRevenueCents = revenue?.revenue.net_cents ?? traffic?.conversions?.totals?.revenue ?? 0;
  const paidCustomers =
    revenue?.revenue.paying_customers ?? traffic?.conversions?.totals?.conversions ?? 0;
  const referralClicks = traffic?.referrals?.totals?.clicks ?? 0;
  const referralVisitors = traffic?.referrals?.totals?.visitors ?? 0;
  const referralClickRate = traffic?.referrals?.totals?.clickRate ?? 0;
  const showReferralMode = !includeRevenue || (!stripeConnected && paidCustomers === 0);

  const topQueries = (gsc?.topQueries ?? []).slice(0, 5);
  const topChannels = (traffic?.sources ?? []).slice(0, 5);
  const topReferrals = (traffic?.referrals?.byTarget ?? []).slice(0, 5);

  // Build time-series for the currently selected North-Star metric
  const chartSeries = useMemo(() => {
    if (activeMetric === 'search') {
      const rows = gsc?.timeSeries ?? [];
      return {
        title: 'Organic Search Clicks',
        labels: rows.map((r) => formatShortDate(r.date)),
        values: rows.map((r) => r.clicks),
        formatter: (v: number) => formatCount(v),
      };
    }
    if (activeMetric === 'visitors') {
      const rows = traffic?.timeSeries ?? [];
      return {
        title: 'Unique Visitors',
        labels: rows.map((r) => formatShortDate(r.date)),
        values: rows.map((r) => r.visitors),
        formatter: (v: number) => formatCount(v),
      };
    }
    if (activeMetric === 'referrals') {
      const refRows = traffic?.referrals?.timeSeries ?? [];
      const trafficRows = traffic?.source === 'ga4' ? [] : (traffic?.timeSeries ?? []);
      if (trafficRows.length > 0 || refRows.length > 0) {
        const byDate = new Map(refRows.map((r) => [r.date, r.clicks]));
        const allDates = Array.from(
          new Set([...trafficRows.map((r) => r.date), ...refRows.map((r) => r.date)]),
        ).sort((a, b) => a.localeCompare(b));
        return {
          title: 'Shop Referral Clicks',
          labels: allDates.map((d) => formatShortDate(d)),
          values: allDates.map((d) => byDate.get(d) ?? 0),
          formatter: (v: number) => formatCount(v),
        };
      }
      return {
        title: 'Shop Referral Clicks',
        labels: [],
        values: [],
        formatter: (v: number) => formatCount(v),
      };
    }
    if (activeMetric === 'conversion') {
      const rows = traffic?.conversions?.timeSeries ?? [];
      return {
        title: 'Conversions',
        labels: rows.map((r) => formatShortDate(r.date)),
        values: rows.map((r) => r.conversions),
        formatter: (v: number) => formatCount(v),
      };
    }
    const rows = revenue?.time_series ?? [];
    return {
      title: 'Net Revenue',
      labels: rows.map((r) => formatShortDate(r.date)),
      values: rows.map((r) => r.net_cents / 100),
      formatter: (v: number) => `$${v.toFixed(0)}`,
    };
  }, [
    activeMetric,
    gsc?.timeSeries,
    revenue?.time_series,
    traffic?.conversions?.timeSeries,
    traffic?.referrals?.timeSeries,
    traffic?.timeSeries,
  ]);

  const chartOption = useMemo<ArcopsEChartOption>(
    () => ({
      grid: { top: 18, right: 18, bottom: 28, left: 48 },
      tooltip: {
        trigger: 'axis',
        axisPointer: trendAxisPointer(),
        borderColor: 'var(--border-strong)',
        backgroundColor: 'var(--surface)',
        textStyle: { color: 'var(--text)' },
      },
      xAxis: {
        type: 'category',
        data: chartSeries.labels,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: 'var(--text-2)', hideOverlap: true },
      },
      yAxis: {
        type: 'value',
        min: 0,
        splitLine: { lineStyle: { color: 'var(--border-soft)' } },
        axisLabel: {
          color: 'var(--text-2)',
          formatter: (v: number) => chartSeries.formatter(v),
        },
      },
      series: [
        {
          type: 'line',
          name: chartSeries.title,
          data: chartSeries.values,
          smooth: true,
          showSymbol: false,
          lineStyle: { color: '#18181b', width: 2.2 },
          itemStyle: { color: '#18181b' },
          areaStyle: {
            color: 'rgba(24, 24, 27, 0.06)',
          },
        },
      ],
    }),
    [chartSeries],
  );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      {/* 1. North-Star Funnel Strip (Click any card to switch the primary trend chart below) */}
      {(includeSearch || includeTraffic || includeRevenue) && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))',
            gap: 12,
          }}
        >
          {includeSearch && (
            <OverviewMetricCard
              label="Search Clicks"
              value={formatCount(searchClicks)}
              sub={`${formatCount(searchImpressions)} impressions`}
              loading={gscLoading}
              active={activeMetric === 'search'}
              onClick={() => setActiveMetric('search')}
            />
          )}
          {includeTraffic && (
            <OverviewMetricCard
              label="Unique Visitors"
              value={formatCount(visitors)}
              sub={`${formatCount(pageviews)} pageviews`}
              loading={trafficLoading}
              active={activeMetric === 'visitors'}
              onClick={() => setActiveMetric('visitors')}
            />
          )}
          {includeTraffic && showReferralMode && (
            <OverviewMetricCard
              label="Shop Referrals"
              value={`${formatCount(referralVisitors)} visitors`}
              sub={`${formatCount(referralClicks)} shop clicks · ${formatPercent(referralClickRate / 100)} CTR`}
              loading={trafficLoading}
              active={activeMetric === 'referrals'}
              onClick={() => setActiveMetric('referrals')}
            />
          )}
          {includeTraffic && !showReferralMode && (
            <OverviewMetricCard
              label="Conversion Rate"
              value={formatPercent(conversionRate / 100)}
              sub="Visitors to goal"
              loading={trafficLoading}
              active={activeMetric === 'conversion'}
              onClick={() => setActiveMetric('conversion')}
            />
          )}
          {includeTraffic && !showReferralMode && referralClicks > 0 && (
            <OverviewMetricCard
              label="Shop Referrals"
              value={`${formatCount(referralVisitors)} visitors`}
              sub={`${formatCount(referralClicks)} shop clicks · ${formatPercent(referralClickRate / 100)} CTR`}
              loading={trafficLoading}
              active={activeMetric === 'referrals'}
              onClick={() => setActiveMetric('referrals')}
            />
          )}
          {includeRevenue && (
            <OverviewMetricCard
              label="Net Revenue"
              value={formatMoneyCents(netRevenueCents)}
              sub={`${formatCount(paidCustomers)} paying customers`}
              loading={revenueLoading}
              active={activeMetric === 'revenue'}
              onClick={() => setActiveMetric('revenue')}
            />
          )}
        </div>
      )}

      {/* 2. Interactive Primary Trend Chart */}
      {(includeSearch || includeTraffic || includeRevenue) && (
        <div
          style={{
            padding: '18px 20px 14px',
            borderRadius: 16,
            border: '1px solid oklch(92% 0.003 260)',
            background: 'var(--surface)',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              marginBottom: 8,
            }}
          >
            <strong style={{ fontSize: 13.5, color: 'oklch(18% 0.01 260)' }}>
              {chartSeries.title} Trend
            </strong>
            <button
              type="button"
              onClick={() =>
                onNavigateSection(
                  activeMetric === 'search'
                    ? 'search'
                    : activeMetric === 'visitors' ||
                        activeMetric === 'conversion' ||
                        activeMetric === 'referrals'
                      ? 'traffic'
                      : 'revenue',
                )
              }
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                border: 0,
                background: 'transparent',
                color: 'oklch(44% 0.01 260)',
                font: 'inherit',
                fontSize: 12,
                fontWeight: 550,
                cursor: 'pointer',
              }}
            >
              <span>Open full report</span>
              <ArrowRightIcon size={12} />
            </button>
          </div>

          {activeChartLoading ? (
            <div
              className="skeleton"
              style={{ height: 170, borderRadius: 12 }}
              aria-hidden="true"
            />
          ) : chartSeries.values.length > 0 ? (
            <ArcopsEChart option={chartOption} ariaLabel={chartSeries.title} />
          ) : (
            <div
              style={{
                height: 170,
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 10,
                color: 'oklch(50% 0.01 260)',
                fontSize: 13,
              }}
            >
              <span>
                {activeMetric === 'search' && !gscConnected
                  ? 'Google Search Console is not connected for this product yet.'
                  : activeMetric === 'revenue' && !stripeConnected
                    ? 'Stripe is not connected for this product yet.'
                    : (activeMetric === 'visitors' || activeMetric === 'conversion') &&
                        !trackerConnected
                      ? 'Analytics is not connected for this product yet.'
                      : `No time-series points recorded for ${chartSeries.title.toLowerCase()} in this range yet.`}
              </span>
              {!readOnly &&
                ((activeMetric === 'search' && !gscConnected) ||
                  (activeMetric === 'revenue' && !stripeConnected) ||
                  ((activeMetric === 'visitors' || activeMetric === 'conversion') &&
                    !trackerConnected)) && (
                  <button
                    type="button"
                    onClick={onOpenConnectApps}
                    style={{
                      height: 30,
                      padding: '0 14px',
                      borderRadius: 999,
                      border: '1px solid oklch(88% 0.004 260)',
                      background: '#fff',
                      color: 'oklch(18% 0.01 260)',
                      font: 'inherit',
                      fontSize: 12,
                      fontWeight: 600,
                      cursor: 'pointer',
                    }}
                  >
                    {activeMetric === 'search'
                      ? 'Connect Search Console'
                      : activeMetric === 'revenue'
                        ? 'Connect Stripe'
                        : 'Connect Analytics'}
                  </button>
                )}
            </div>
          )}
        </div>
      )}

      {/* 3. Mika Shipped Impact Strip (Connects Mika's actions to the numbers) */}
      {shippedCards.length > 0 && (
        <div
          style={{
            padding: '14px 18px',
            borderRadius: 14,
            border: '1px solid oklch(92% 0.003 260)',
            background: 'oklch(98.6% 0.002 260)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            flexWrap: 'wrap',
            gap: 12,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <CheckCircleIcon
              size={18}
              weight="fill"
              style={{ color: 'oklch(58% 0.16 150)', flex: 'none' }}
            />
            <div style={{ fontSize: 13, color: 'oklch(22% 0.01 260)' }}>
              <strong>{shippedCards.length} verified updates shipped</strong>
              <span style={{ color: 'oklch(48% 0.01 260)', marginLeft: 8 }}>
                Latest: {shippedCards[0]?.title}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* 4. Three Stage Breakdown Cards: Search Queries | Acquisition Channels | Revenue Attribution */}
      {(includeSearch || includeTraffic || includeRevenue) && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))',
            gap: 16,
          }}
        >
          {/* Card 1: Search Visibility */}
          {includeSearch && (
            <div
              style={{
                padding: '18px 20px',
                borderRadius: 16,
                border: '1px solid oklch(92% 0.003 260)',
                background: 'var(--surface)',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
                gap: 14,
              }}
            >
              <div>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: 12,
                  }}
                >
                  <strong style={{ fontSize: 14, color: 'oklch(16% 0.01 260)' }}>
                    Top Search Queries
                  </strong>
                  <ChartLineUpIcon size={16} style={{ color: 'oklch(52% 0.01 260)' }} />
                </div>

                {gscLoading ? (
                  <div
                    style={{ display: 'flex', flexDirection: 'column', gap: 9 }}
                    aria-hidden="true"
                  >
                    {Array.from({ length: 3 }, (_, idx) => (
                      <div
                        key={idx}
                        style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}
                      >
                        <span
                          className="skeleton"
                          style={{ width: '58%', height: 13, borderRadius: 6 }}
                        />
                        <span
                          className="skeleton"
                          style={{ width: 64, height: 12, borderRadius: 6 }}
                        />
                      </div>
                    ))}
                  </div>
                ) : topQueries.length === 0 ? (
                  <p style={{ margin: 0, fontSize: 12.5, color: 'oklch(54% 0.01 260)' }}>
                    {gscConnected || readOnly
                      ? 'No search queries recorded in this date range yet.'
                      : 'Connect Google Search Console to see which queries bring organic visitors.'}
                  </p>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {topQueries.map((q) => (
                      <div
                        key={q.query}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 10,
                          fontSize: 13,
                        }}
                      >
                        <span
                          style={{
                            color: 'oklch(24% 0.01 260)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {q.query}
                        </span>
                        <span
                          style={{
                            fontSize: 12,
                            fontWeight: 560,
                            color: 'oklch(46% 0.01 260)',
                            flex: 'none',
                          }}
                        >
                          {formatCount(q.clicks)} clicks · #{q.position.toFixed(1)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {(gsc?.linked || !readOnly) && (
                <button
                  type="button"
                  onClick={() =>
                    gsc?.linked || readOnly ? onNavigateSection('search') : onOpenConnectApps()
                  }
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: 0,
                    border: 0,
                    background: 'transparent',
                    color: 'oklch(28% 0.01 260)',
                    font: 'inherit',
                    fontSize: 12.5,
                    fontWeight: 580,
                    cursor: 'pointer',
                  }}
                >
                  <span>
                    {gsc?.linked || readOnly ? 'Explore Search Console' : 'Connect Search Console'}
                  </span>
                  <ArrowRightIcon size={13} />
                </button>
              )}
            </div>
          )}

          {/* Card 2: Traffic Channels */}
          {includeTraffic && (
            <div
              style={{
                padding: '18px 20px',
                borderRadius: 16,
                border: '1px solid oklch(92% 0.003 260)',
                background: 'var(--surface)',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
                gap: 14,
              }}
            >
              <div>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: 12,
                  }}
                >
                  <strong style={{ fontSize: 14, color: 'oklch(16% 0.01 260)' }}>
                    Acquisition Channels
                  </strong>
                  <GlobeHemisphereWestIcon size={16} style={{ color: 'oklch(52% 0.01 260)' }} />
                </div>

                {trafficLoading ? (
                  <div
                    style={{ display: 'flex', flexDirection: 'column', gap: 9 }}
                    aria-hidden="true"
                  >
                    {Array.from({ length: 3 }, (_, idx) => (
                      <div
                        key={idx}
                        style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}
                      >
                        <span
                          className="skeleton"
                          style={{ width: '54%', height: 13, borderRadius: 6 }}
                        />
                        <span
                          className="skeleton"
                          style={{ width: 58, height: 12, borderRadius: 6 }}
                        />
                      </div>
                    ))}
                  </div>
                ) : topChannels.length === 0 ? (
                  <p style={{ margin: 0, fontSize: 12.5, color: 'oklch(54% 0.01 260)' }}>
                    {readOnly
                      ? 'No channel activity recorded in this date range yet.'
                      : 'Connect Google Analytics 4 in Connect apps to measure visitors by channel.'}
                  </p>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {topChannels.map((ch) => (
                      <div
                        key={ch.name}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 10,
                          fontSize: 13,
                        }}
                      >
                        <span style={{ color: 'oklch(24% 0.01 260)' }}>{ch.name}</span>
                        <span
                          style={{ fontSize: 12, fontWeight: 560, color: 'oklch(46% 0.01 260)' }}
                        >
                          {formatCount(ch.visitors)} visitors
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => onNavigateSection('traffic')}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: 0,
                  border: 0,
                  background: 'transparent',
                  color: 'oklch(28% 0.01 260)',
                  font: 'inherit',
                  fontSize: 12.5,
                  fontWeight: 580,
                  cursor: 'pointer',
                }}
              >
                <span>Explore Traffic &amp; Audience</span>
                <ArrowRightIcon size={13} />
              </button>
            </div>
          )}

          {/* Card 2b: Outbound Shop Referrals (shown on partner/non-revenue reports or when referral clicks exist) */}
          {includeTraffic && (!includeRevenue || referralClicks > 0) && (
            <div
              style={{
                padding: '18px 20px',
                borderRadius: 16,
                border: '1px solid oklch(92% 0.003 260)',
                background: 'var(--surface)',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
                gap: 14,
              }}
            >
              <div>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: 12,
                  }}
                >
                  <strong style={{ fontSize: 14, color: 'oklch(16% 0.01 260)' }}>
                    Outbound Shop Referrals
                  </strong>
                  <LinkSimpleIcon size={16} style={{ color: 'oklch(52% 0.01 260)' }} />
                </div>

                {trafficLoading ? (
                  <div
                    style={{ display: 'flex', flexDirection: 'column', gap: 9 }}
                    aria-hidden="true"
                  >
                    {Array.from({ length: 3 }, (_, idx) => (
                      <div
                        key={idx}
                        style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}
                      >
                        <span
                          className="skeleton"
                          style={{ width: '58%', height: 13, borderRadius: 6 }}
                        />
                        <span
                          className="skeleton"
                          style={{ width: 64, height: 12, borderRadius: 6 }}
                        />
                      </div>
                    ))}
                  </div>
                ) : topReferrals.length === 0 ? (
                  <p style={{ margin: 0, fontSize: 12.5, color: 'oklch(54% 0.01 260)' }}>
                    No outbound shop clicks recorded in this date range yet. Clicks on partner
                    product cards and storefront links appear here by product and placement.
                  </p>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {topReferrals.map((item) => (
                      <div
                        key={item.name}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 10,
                          fontSize: 13,
                        }}
                      >
                        <span
                          style={{
                            color: 'oklch(24% 0.01 260)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {item.name}
                        </span>
                        <span
                          style={{
                            fontSize: 12,
                            fontWeight: 560,
                            color: 'oklch(46% 0.01 260)',
                            flex: 'none',
                          }}
                        >
                          {formatCount(item.clicks)} clicks · {formatCount(item.visitors)} visitors
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => onNavigateSection('traffic')}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: 0,
                  border: 0,
                  background: 'transparent',
                  color: 'oklch(28% 0.01 260)',
                  font: 'inherit',
                  fontSize: 12.5,
                  fontWeight: 580,
                  cursor: 'pointer',
                }}
              >
                <span>Explore Referral Breakdown</span>
                <ArrowRightIcon size={13} />
              </button>
            </div>
          )}

          {/* Card 3: Revenue & Customer Attribution */}
          {includeRevenue && (
            <div
              style={{
                padding: '18px 20px',
                borderRadius: 16,
                border: '1px solid oklch(92% 0.003 260)',
                background: 'var(--surface)',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
                gap: 14,
              }}
            >
              <div>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: 12,
                  }}
                >
                  <strong style={{ fontSize: 14, color: 'oklch(16% 0.01 260)' }}>
                    Recent Revenue &amp; Attribution
                  </strong>
                  <CurrencyDollarIcon size={16} style={{ color: 'oklch(52% 0.01 260)' }} />
                </div>

                {revenueJourneyLoading || revenueLoading ? (
                  <div
                    style={{ display: 'flex', flexDirection: 'column', gap: 9 }}
                    aria-hidden="true"
                  >
                    {Array.from({ length: 3 }, (_, idx) => (
                      <div
                        key={idx}
                        style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}
                      >
                        <span
                          className="skeleton"
                          style={{ width: '62%', height: 13, borderRadius: 6 }}
                        />
                        <span
                          className="skeleton"
                          style={{ width: 48, height: 12, borderRadius: 6 }}
                        />
                      </div>
                    ))}
                  </div>
                ) : recentPayments.length === 0 ? (
                  <p style={{ margin: 0, fontSize: 12.5, color: 'oklch(54% 0.01 260)' }}>
                    {readOnly
                      ? 'No payments recorded in this date range yet.'
                      : 'Connect Stripe in Connect apps to attribute subscriptions and payments to channels.'}
                  </p>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {recentPayments.map((pmt) => (
                      <div
                        key={pmt.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 10,
                          fontSize: 13,
                        }}
                      >
                        <span
                          style={{
                            color: 'oklch(24% 0.01 260)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {pmt.customer_email || pmt.first_source || 'Customer'}
                        </span>
                        <span
                          style={{ fontSize: 12, fontWeight: 600, color: 'oklch(20% 0.01 260)' }}
                        >
                          {formatMoneyCents(pmt.amount_cents)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <button
                type="button"
                onClick={() => onNavigateSection('revenue')}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  padding: 0,
                  border: 0,
                  background: 'transparent',
                  color: 'oklch(28% 0.01 260)',
                  font: 'inherit',
                  fontSize: 12.5,
                  fontWeight: 580,
                  cursor: 'pointer',
                }}
              >
                <span>Explore Revenue &amp; Attribution</span>
                <ArrowRightIcon size={13} />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function OverviewMetricCard({
  label,
  value,
  sub,
  loading = false,
  active,
  onClick,
}: {
  label: string;
  value: string;
  sub: string;
  loading?: boolean;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'flex-start',
        gap: 6,
        padding: '16px 18px',
        borderRadius: 16,
        border: active ? '1px solid oklch(80% 0.006 260)' : '1px solid oklch(92.5% 0.003 260)',
        background: active ? '#fff' : 'oklch(98.4% 0.001 260)',
        boxShadow: active ? '0 3px 10px oklch(0% 0 0 / 0.04)' : 'none',
        font: 'inherit',
        textAlign: 'left',
        cursor: 'pointer',
        transition: 'border-color 120ms ease, background-color 120ms ease, box-shadow 120ms ease',
      }}
    >
      <span
        style={{
          fontSize: 12,
          fontWeight: active ? 620 : 550,
          color: active ? 'oklch(18% 0.01 260)' : 'oklch(50% 0.01 260)',
        }}
      >
        {label}
      </span>
      {loading ? (
        <>
          <span
            className="skeleton"
            style={{ width: 68, height: 26, borderRadius: 8, marginTop: 2, marginBottom: 2 }}
            aria-hidden="true"
          />
          <span
            className="skeleton"
            style={{ width: 96, height: 12, borderRadius: 6 }}
            aria-hidden="true"
          />
        </>
      ) : (
        <>
          <strong
            style={{
              fontSize: 24,
              fontWeight: 650,
              letterSpacing: '-0.025em',
              color: 'oklch(15% 0.01 260)',
            }}
          >
            {value}
          </strong>
          <span style={{ fontSize: 11.5, color: 'oklch(54% 0.01 260)' }}>{sub}</span>
        </>
      )}
    </button>
  );
}

const portfolioActionButtonStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 5,
  height: 28,
  padding: '0 11px',
  borderRadius: 999,
  border: '1px solid var(--border-strong)',
  background: 'var(--surface)',
  color: 'var(--text)',
  font: 'inherit',
  fontSize: 12,
  fontWeight: 600,
  cursor: 'pointer',
  whiteSpace: 'nowrap',
};

function compactPortfolioUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const path = `${parsed.pathname}${parsed.search}`;
    return path === '/' ? parsed.hostname : `${parsed.hostname}${path}`;
  } catch {
    return rawUrl;
  }
}

function safePortfolioHref(rawUrl: string | null | undefined): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return null;
  return trimmed;
}

function formatPortfolioSeverityLabel(severity: SeoAuditFinding['severity']): string {
  if (severity === 'critical') return 'Critical';
  if (severity === 'warning') return 'Warning';
  return 'Opportunity';
}

function formatPortfolioCpc(cpc: number | null): string {
  return cpc != null && Number.isFinite(cpc) ? `$${cpc.toFixed(2)}` : 'n/a';
}

function portfolioBarWidthStyle(value: number, max: number): CSSProperties {
  const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;
  return { '--ranked-width': `${pct}%` } as CSSProperties;
}

function pickTopPriorityFinding(findings: SeoAuditFinding[]): SeoAuditFinding | null {
  return (
    findings.find((item) => item.severity === 'critical') ??
    findings.find((item) => item.severity === 'warning') ??
    findings[0] ??
    null
  );
}

function PortfolioAuditOverview({
  workspaceId,
  allSites,
  activeSiteId,
  includeAudit,
  includeAuthority,
  onSelectProduct,
  onNavigateSection,
}: {
  workspaceId: string;
  allSites: Array<{
    id: number;
    name: string;
    domain: string;
    logo_url: string | null;
  }>;
  activeSiteId: number;
  includeAudit: boolean;
  includeAuthority: boolean;
  onSelectProduct: (siteId: number) => void;
  onNavigateSection: (section: AnalyticsSectionId) => void;
}) {
  const auditQueries = useQueries({
    queries: allSites.map((s) => ({
      queryKey: siteSeoAuditQueryKey(workspaceId, s.id),
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        apiFetch<SeoAuditPayload>(`/api/sites/${s.id}/seo-audit`, { signal }),
      enabled: Boolean(includeAudit && s.id > 0),
    })),
  });

  // Only query authority snapshots when audit is omitted from the share link.
  const authorityQueries = useQueries({
    queries: allSites.map((s) => ({
      ...siteAuthorityQueryOptions(workspaceId, s.id),
      enabled: Boolean(!includeAudit && includeAuthority && s.id > 0),
    })),
  });

  const loadingAny = includeAudit
    ? auditQueries.some((q) => q.isPending)
    : authorityQueries.some((q) => q.isPending);
  const hasErrors = includeAudit
    ? auditQueries.some((q) => q.isError)
    : authorityQueries.some((q) => q.isError);

  let auditedCount = 0;
  let totalKeywords = 0;
  let totalReferringDomains = 0;
  let totalBacklinks = 0;
  let totalBrokenBacklinks = 0;
  let criticalCount = 0;
  let warningCount = 0;

  if (includeAudit) {
    for (const q of auditQueries) {
      const snapshot = q.data?.snapshot;
      if (!snapshot) continue;
      auditedCount += 1;
      totalKeywords += snapshot.rankedKeywordsTotal ?? 0;
      totalReferringDomains += snapshot.referringDomains ?? 0;
      totalBacklinks += snapshot.backlinks ?? 0;
      for (const finding of snapshot.findings ?? []) {
        if (finding.severity === 'critical') criticalCount += 1;
        else if (finding.severity === 'warning') warningCount += 1;
      }
    }
  } else {
    for (const q of authorityQueries) {
      const latest = q.data?.snapshots?.[0];
      if (!latest) continue;
      auditedCount += 1;
      totalReferringDomains += latest.referringDomains ?? 0;
      totalBacklinks += latest.backlinks ?? 0;
      totalBrokenBacklinks += latest.brokenBacklinks ?? 0;
    }
  }

  const totalPriorityFindings = criticalCount + warningCount;
  const allAuditsComplete =
    !loadingAny && !hasErrors && allSites.length > 0 && auditedCount === allSites.length;
  const siteListDetail =
    allSites.length > 0
      ? allSites.map((s) => s.domain || s.name).join(' · ')
      : 'No products selected';

  const productsAuditedValue = loadingAny
    ? '...'
    : auditedCount === allSites.length
      ? `${formatCount(auditedCount)} ${auditedCount === 1 ? 'product' : 'products'}`
      : `${formatCount(auditedCount)} of ${formatCount(allSites.length)}`;

  const keywordsValue = loadingAny
    ? '...'
    : auditedCount === 0
      ? hasErrors
        ? 'Unavailable'
        : 'Not audited'
      : formatCount(totalKeywords);
  const keywordsDetail = loadingAny
    ? 'Checking SEO audit snapshots'
    : auditedCount === 0
      ? hasErrors
        ? 'Could not load audit snapshots'
        : 'No SEO audit snapshots recorded yet'
      : `Across ${formatCount(auditedCount)} ${auditedCount === 1 ? 'domain' : 'domains'} in DataForSEO US`;

  const referringDomainsValue = loadingAny
    ? '...'
    : auditedCount === 0
      ? hasErrors
        ? 'Unavailable'
        : includeAudit
          ? 'Not audited'
          : 'No snapshots'
      : formatCount(totalReferringDomains);
  const referringDomainsDetail = loadingAny
    ? 'Checking backlink totals'
    : auditedCount === 0
      ? hasErrors
        ? 'Could not load backlink data'
        : 'No snapshots recorded yet'
      : `${formatCount(totalBacklinks)} backlinks total`;

  const priorityFindingsValue = loadingAny
    ? '...'
    : auditedCount === 0
      ? hasErrors
        ? 'Unavailable'
        : 'Not audited'
      : totalPriorityFindings > 0
        ? formatCount(totalPriorityFindings)
        : allAuditsComplete
          ? '0'
          : 'Incomplete';
  const priorityFindingsDetail = loadingAny
    ? 'Checking findings across portfolio'
    : auditedCount === 0
      ? hasErrors
        ? 'Audit requests failed'
        : 'No audit snapshots recorded'
      : totalPriorityFindings > 0
        ? allAuditsComplete
          ? `${formatCount(criticalCount)} critical · ${formatCount(warningCount)} warnings`
          : `${formatCount(criticalCount)} critical · ${formatCount(warningCount)} warn (${formatCount(auditedCount)}/${formatCount(allSites.length)} audited)`
        : allAuditsComplete
          ? `${formatCount(criticalCount)} critical · ${formatCount(warningCount)} warnings`
          : `0 found so far · ${formatCount(auditedCount)}/${formatCount(allSites.length)} audited`;
  const priorityFindingsTone: 'neutral' | 'positive' | 'warning' =
    loadingAny || auditedCount === 0
      ? 'neutral'
      : totalPriorityFindings > 0
        ? 'warning'
        : allAuditsComplete
          ? 'positive'
          : 'neutral';

  const brokenBacklinksValue = loadingAny
    ? '...'
    : auditedCount === 0
      ? hasErrors
        ? 'Unavailable'
        : 'No snapshots'
      : totalBrokenBacklinks > 0
        ? formatCount(totalBrokenBacklinks)
        : allAuditsComplete
          ? '0'
          : 'Incomplete';
  const brokenBacklinksDetail = loadingAny
    ? 'Checking authority snapshots'
    : auditedCount === 0
      ? hasErrors
        ? 'Authority requests failed'
        : 'No authority snapshots recorded'
      : allAuditsComplete
        ? 'Across latest authority snapshots'
        : `${formatCount(auditedCount)}/${formatCount(allSites.length)} snapshots loaded`;
  const brokenBacklinksTone: 'neutral' | 'positive' | 'warning' =
    loadingAny || auditedCount === 0
      ? 'neutral'
      : totalBrokenBacklinks > 0
        ? 'warning'
        : allAuditsComplete
          ? 'positive'
          : 'neutral';

  const activeIndex = allSites.findIndex((s) => s.id === activeSiteId);
  const resolvedIndex = activeIndex >= 0 ? activeIndex : 0;
  const activeProduct = allSites[resolvedIndex];
  const activeSiteLabel = activeProduct?.name || activeProduct?.domain || 'Active product';
  const activeAuditQuery = auditQueries[resolvedIndex];
  const activeSnapshot = activeAuditQuery?.data?.snapshot ?? null;
  const demandGaps = (activeSnapshot?.keywords?.demandGaps ?? []).slice(0, 5);
  const rankedKeywords = (activeSnapshot?.keywords?.ranked ?? []).slice(0, 5);
  const showingDemandGaps = demandGaps.length > 0;
  const maxOpportunityVolume = showingDemandGaps
    ? Math.max(...demandGaps.map((item) => item.volume), 1)
    : Math.max(...rankedKeywords.map((item) => item.volume), 1);

  return (
    <div className="site-dashboard">
      <div className="dashboard-metrics">
        <DashboardMetric
          label={includeAudit ? 'Products Audited' : 'Products Included'}
          value={
            includeAudit
              ? productsAuditedValue
              : `${formatCount(allSites.length)} ${allSites.length === 1 ? 'product' : 'products'}`
          }
          detail={siteListDetail}
          tone="neutral"
        />
        {includeAudit ? (
          <DashboardMetric
            label="US Ranked Keywords"
            value={keywordsValue}
            detail={keywordsDetail}
            tone={!loadingAny && auditedCount > 0 && totalKeywords > 0 ? 'positive' : 'neutral'}
          />
        ) : (
          <DashboardMetric
            label="Authority Snapshots"
            value={
              loadingAny
                ? '...'
                : auditedCount === 0 && hasErrors
                  ? 'Unavailable'
                  : formatCount(auditedCount)
            }
            detail={
              auditedCount === 0 && hasErrors
                ? 'Could not load authority snapshots'
                : `Across ${formatCount(allSites.length)} ${allSites.length === 1 ? 'domain' : 'domains'}`
            }
            tone={!loadingAny && auditedCount > 0 ? 'positive' : 'neutral'}
          />
        )}
        <DashboardMetric
          label="Referring Domains"
          value={referringDomainsValue}
          detail={referringDomainsDetail}
          tone={
            !loadingAny && auditedCount > 0 && totalReferringDomains > 0 ? 'positive' : 'neutral'
          }
        />
        {includeAudit ? (
          <DashboardMetric
            label="Priority Findings"
            value={priorityFindingsValue}
            detail={priorityFindingsDetail}
            tone={priorityFindingsTone}
          />
        ) : (
          <DashboardMetric
            label="Broken Backlinks"
            value={brokenBacklinksValue}
            detail={brokenBacklinksDetail}
            tone={brokenBacklinksTone}
          />
        )}
      </div>

      <DashboardPanel
        title="Portfolio breakdown"
        action={
          <PeriodBadge>
            {`${formatCount(allSites.length)} ${allSites.length === 1 ? 'product' : 'products'}`}
          </PeriodBadge>
        }
      >
        {allSites.length === 0 ? (
          <div style={{ padding: '14px 20px', fontSize: 13, color: 'var(--text-2)' }}>
            No products are included in this report.
          </div>
        ) : (
          allSites.map((s, index) => {
            const auditQuery = auditQueries[index];
            const authorityQuery = authorityQueries[index];
            const snapshot = includeAudit ? (auditQuery?.data?.snapshot ?? null) : null;
            const latestAuthority = !includeAudit
              ? (authorityQuery?.data?.snapshots?.[0] ?? null)
              : null;
            const findings = snapshot?.findings ?? [];
            const productIssueCount = findings.filter(
              (item) => item.severity === 'critical' || item.severity === 'warning',
            ).length;
            const topFinding = pickTopPriorityFinding(findings);
            const showDomain = Boolean(
              s.domain && s.name && s.domain.toLowerCase() !== s.name.toLowerCase(),
            );
            const isPending = includeAudit ? auditQuery?.isPending : authorityQuery?.isPending;
            const isError = includeAudit ? auditQuery?.isError : authorityQuery?.isError;

            return (
              <div
                key={s.id}
                style={{
                  padding: '16px 20px',
                  borderTop: index > 0 ? '1px solid var(--border-soft)' : undefined,
                  display: 'grid',
                  gap: 10,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: 8,
                  }}
                >
                  <SiteMark
                    name={s.name || s.domain}
                    domain={s.domain}
                    logoUrl={s.logo_url}
                    size="small"
                  />
                  <strong style={{ fontSize: 14, fontWeight: 600, color: 'var(--text)' }}>
                    {s.name || s.domain}
                  </strong>
                  {showDomain && <span className="setting-value mono">{s.domain}</span>}
                  {s.id === activeSiteId && (
                    <span
                      className="chip"
                      style={{
                        border: '1px solid var(--border-strong)',
                        background: 'var(--surface)',
                        color: 'var(--text)',
                      }}
                    >
                      Active
                    </span>
                  )}
                  {snapshot && (
                    <span className={productIssueCount > 0 ? 'chip c-warn' : 'chip c-ok'}>
                      {findings.length > 0
                        ? `${formatCount(findings.length)} ${findings.length === 1 ? 'finding' : 'findings'}`
                        : 'Healthy'}
                    </span>
                  )}
                  {snapshot?.domainRank !== null && snapshot?.domainRank !== undefined && (
                    <span className="chip c-mute">
                      {`Domain rank ${formatCount(snapshot.domainRank)}`}
                    </span>
                  )}
                  <div
                    style={{
                      marginLeft: 'auto',
                      display: 'inline-flex',
                      alignItems: 'center',
                      flexWrap: 'wrap',
                      gap: 8,
                    }}
                  >
                    {includeAudit && (
                      <button
                        type="button"
                        onClick={() => {
                          onSelectProduct(s.id);
                          onNavigateSection('audit');
                        }}
                        style={portfolioActionButtonStyle}
                      >
                        Inspect SEO Audit
                      </button>
                    )}
                    {includeAuthority && (
                      <button
                        type="button"
                        onClick={() => {
                          onSelectProduct(s.id);
                          onNavigateSection('authority');
                        }}
                        style={portfolioActionButtonStyle}
                      >
                        Authority
                      </button>
                    )}
                  </div>
                </div>

                <div
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: '6px 16px',
                    fontSize: 12.5,
                    color: 'var(--text-2)',
                  }}
                >
                  {isPending ? (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }} aria-hidden="true">
                      <span
                        className="skeleton"
                        style={{ width: 140, height: 14, borderRadius: 6 }}
                      />
                      <span
                        className="skeleton"
                        style={{ width: 180, height: 14, borderRadius: 6 }}
                      />
                      <span
                        className="skeleton"
                        style={{ width: 150, height: 14, borderRadius: 6 }}
                      />
                    </div>
                  ) : isError ? (
                    <span>
                      {includeAudit
                        ? 'Could not load SEO audit snapshot.'
                        : 'Could not load authority snapshot.'}
                    </span>
                  ) : includeAudit ? (
                    snapshot ? (
                      <>
                        <span>
                          {`US Ranked Keywords: ${formatCount(snapshot.rankedKeywordsTotal)}`}
                        </span>
                        <span>
                          {`Sitemap: ${snapshot.technical.sitemapUrlCount !== null ? `${formatCount(snapshot.technical.sitemapUrlCount)} URLs` : 'Not found'} (robots.txt ${snapshot.technical.robotsTxtStatus ?? 'missing'} · sitemap.xml ${snapshot.technical.sitemapStatus ?? 'missing'})`}
                        </span>
                        <span>
                          {`Referring Domains: ${formatCount(snapshot.referringDomains)} (${formatCount(snapshot.backlinks)} backlinks)`}
                        </span>
                        <span>
                          {`On-Page: ${snapshot.technical.httpStatus ? `HTTP ${snapshot.technical.httpStatus}` : 'Checked'}`}
                        </span>
                      </>
                    ) : (
                      <span>No SEO audit snapshot recorded yet.</span>
                    )
                  ) : latestAuthority ? (
                    <>
                      <span>
                        {`Referring Domains: ${formatCount(latestAuthority.referringDomains)} (${formatCount(latestAuthority.backlinks)} backlinks)`}
                      </span>
                      <span>
                        {`Broken Backlinks: ${formatCount(latestAuthority.brokenBacklinks)}`}
                      </span>
                      <span>{`Spam Score: ${formatCount(latestAuthority.spamScore)}%`}</span>
                    </>
                  ) : (
                    <span>No authority snapshot recorded yet.</span>
                  )}
                </div>

                {includeAudit && topFinding && (
                  <div style={{ fontSize: 12.5, lineHeight: 1.55 }}>
                    <span
                      className={
                        topFinding.severity === 'opportunity' ? 'chip c-ok' : 'chip c-warn'
                      }
                      style={{ marginRight: 8, verticalAlign: 'middle' }}
                    >
                      {formatPortfolioSeverityLabel(topFinding.severity)}
                    </span>
                    <strong style={{ color: 'var(--text)', fontWeight: 600, marginRight: 8 }}>
                      {topFinding.title}
                    </strong>
                    <span style={{ color: 'var(--text-2)' }}>
                      Recommended fix: {topFinding.recommendation}
                    </span>
                  </div>
                )}
              </div>
            );
          })
        )}
      </DashboardPanel>

      {includeAudit && activeProduct && (
        <DashboardPanel
          title={`${activeSiteLabel} · ${showingDemandGaps ? 'Demand gaps' : 'Top ranked keywords'}`}
          action={
            <div className="dashboard-panel-actions">
              <button
                type="button"
                onClick={() => {
                  onSelectProduct(activeProduct.id);
                  onNavigateSection('audit');
                }}
                style={portfolioActionButtonStyle}
              >
                Inspect SEO Audit
              </button>
              {includeAuthority && (
                <button
                  type="button"
                  onClick={() => {
                    onSelectProduct(activeProduct.id);
                    onNavigateSection('authority');
                  }}
                  style={portfolioActionButtonStyle}
                >
                  Authority
                </button>
              )}
            </div>
          }
        >
          {activeAuditQuery?.isPending ? (
            <div style={{ padding: '14px 20px', color: 'var(--text-2)', fontSize: 13 }}>
              {`Loading keyword opportunities for ${activeSiteLabel}...`}
            </div>
          ) : activeAuditQuery?.isError ? (
            <div style={{ padding: '14px 20px', color: 'var(--text-2)', fontSize: 13 }}>
              {`Could not load keyword opportunities for ${activeSiteLabel}.`}
            </div>
          ) : showingDemandGaps ? (
            <div className="ranked-list">
              {demandGaps.map((gap, index) => (
                <div
                  key={`${gap.keyword}:${index}`}
                  className="ranked-row"
                  style={{
                    ...portfolioBarWidthStyle(gap.volume, maxOpportunityVolume),
                    padding: '12px 20px',
                  }}
                >
                  <div className="ranked-copy">
                    <span className="ranked-label" title={gap.keyword}>
                      <span>{gap.keyword}</span>
                      {gap.competition && <span className="chip c-mute">{gap.competition}</span>}
                    </span>
                    <small title={gap.currentPage ?? undefined}>
                      {gap.currentPage
                        ? `Current page: ${compactPortfolioUrl(gap.currentPage)}`
                        : 'No dedicated landing page targeting this term'}
                    </small>
                  </div>
                  <span className="ranked-value">
                    <strong>{`${formatCount(gap.volume)}/mo`}</strong>
                    <small>{`CPC ${formatPortfolioCpc(gap.cpc)}`}</small>
                  </span>
                </div>
              ))}
            </div>
          ) : rankedKeywords.length > 0 ? (
            <div className="ranked-list">
              {rankedKeywords.map((row, index) => {
                const targetHref = safePortfolioHref(row.url);
                return (
                  <div
                    key={`${row.keyword}:${row.url}:${index}`}
                    className="ranked-row"
                    style={{
                      ...portfolioBarWidthStyle(row.volume, maxOpportunityVolume),
                      padding: '12px 20px',
                    }}
                  >
                    <div className="ranked-copy">
                      <span className="ranked-label" title={row.keyword}>
                        <span className="chip c-mute">{`Rank #${formatCount(row.position)}`}</span>
                        <span>{row.keyword}</span>
                      </span>
                      <small title={row.url}>
                        {row.title ? `${row.title} · ` : ''}
                        {targetHref ? (
                          <a
                            href={targetHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            style={{ color: 'inherit', textDecoration: 'none' }}
                          >
                            {compactPortfolioUrl(row.url)}
                          </a>
                        ) : (
                          compactPortfolioUrl(row.url)
                        )}
                      </small>
                    </div>
                    <span className="ranked-value">
                      <strong>{`${formatCount(row.volume)}/mo`}</strong>
                      <small>{`CPC ${formatPortfolioCpc(row.cpc)}`}</small>
                    </span>
                  </div>
                );
              })}
            </div>
          ) : (
            <div
              style={{
                padding: '14px 20px',
                color: 'var(--text-2)',
                fontSize: 13,
                lineHeight: 1.5,
              }}
            >
              <strong style={{ color: 'var(--text)', fontWeight: 600, marginRight: 8 }}>
                {activeSnapshot
                  ? 'No ranked keywords or demand gaps recorded yet.'
                  : 'No SEO audit snapshot recorded yet.'}
              </strong>
              <span>
                {activeSnapshot
                  ? `Inspect the full SEO & Technical Audit for ${activeSiteLabel} to review technical checks and findings.`
                  : `No audit snapshot is available for ${activeSiteLabel} yet.`}
              </span>
            </div>
          )}
        </DashboardPanel>
      )}
    </div>
  );
}
