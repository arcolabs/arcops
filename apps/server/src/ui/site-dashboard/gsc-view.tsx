import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowsClockwiseIcon as FiRefreshCw } from '@phosphor-icons/react';

import { ChartViewSwitch } from '@/ui/chart-utils';
import type { AnalyticsRange } from '@/ui/analytics-range';
import type { SiteOrganicSearchProvider } from '@/ui/site-navigation';
import { DashboardError, DashboardPanel, PeriodBadge } from '@/ui/dashboard';
import { formatCount, formatPercent } from '@/ui/format';
import { IntegrationStatus } from '@/ui/integration-status';
import { apiFetch } from '@/ui/query-request';
import {
  siteGscAnomaliesQueryOptions,
  siteGscQueryOptions,
  siteGscSitemapsQueryOptions,
  type GscAnomaliesReport,
  type GscInsightRow,
  type GscSitemapPayload,
} from '@/ui/query-options';
import { RankedList, SplitPanel } from './shared';
import { CountryFlag } from '@/ui/country-flag';
import { TechIcon } from '@/ui/semantic-icon';
import { GscDrilldown, type GscSelection } from './gsc-drilldown';
import { BingWebmasterView } from './bing-view';
import { YandexWebmasterView } from './yandex-view';
import {
  SearchActiveLegend,
  SearchCompareToggle,
  SearchKpiToggleStrip,
  SearchPerformanceChart,
  toggleActiveMetrics,
  type SearchChartMetricKey,
} from './search-performance-chart';
import { SearchInventoryTable, type SearchInventoryItem } from './search-inventory-table';
import { useWorkspaceRoute } from '@/ui/workspace-route';
import {
  OrganicSearchHealthLoading,
  OrganicSearchLoading,
  OrganicSearchSetupState,
} from './organic-search-states';

const INSIGHT_TABS = [
  ['winners', 'Winners'],
  ['opportunities', 'Opportunities'],
  ['quickWins', 'Quick wins'],
  ['losers', 'Declining'],
  ['newQueries', 'New'],
  ['lost', 'Lost'],
] as const;

const SEARCH_METRIC_KEYS: ReadonlyArray<SearchChartMetricKey> = [
  'clicks',
  'impressions',
  'ctr',
  'position',
];

const AI_SEARCH_METRIC_KEYS: ReadonlyArray<SearchChartMetricKey> = ['clicks', 'impressions', 'ctr'];

const INVENTORY_VIEWS = [
  { value: 'queries', label: 'Queries' },
  { value: 'pages', label: 'Pages' },
  { value: 'aiPages', label: 'AI Pages' },
] as const;

type InventoryView = (typeof INVENTORY_VIEWS)[number]['value'];

export function GscView({
  workspaceId,
  siteId,
  range,
  provider,
  canManageWorkspace,
}: {
  workspaceId: string;
  siteId: number;
  range: AnalyticsRange;
  provider: SiteOrganicSearchProvider;
  canManageWorkspace: boolean;
}) {
  return (
    <div className="site-dashboard organic-search-workbench">
      {provider === 'google' ? (
        <GoogleSearchConsoleView workspaceId={workspaceId} siteId={siteId} range={range} />
      ) : provider === 'yandex' ? (
        <YandexWebmasterView
          workspaceId={workspaceId}
          siteId={siteId}
          range={range}
          canManageWorkspace={canManageWorkspace}
        />
      ) : (
        <BingWebmasterView
          workspaceId={workspaceId}
          siteId={siteId}
          range={range}
          canManageWorkspace={canManageWorkspace}
        />
      )}
    </div>
  );
}

function GoogleSearchConsoleView({
  workspaceId,
  siteId,
  range,
}: {
  workspaceId: string;
  siteId: number;
  range: AnalyticsRange;
}) {
  const route = useWorkspaceRoute();
  const queryClient = useQueryClient();
  const [insight, setInsight] = useState<(typeof INSIGHT_TABS)[number][0]>('winners');
  const [selection, setSelection] = useState<GscSelection | null>(null);
  const [activeMetrics, setActiveMetrics] = useState<SearchChartMetricKey[]>([
    'clicks',
    'impressions',
  ]);
  const [compareEnabled, setCompareEnabled] = useState(false);
  const [aiActiveMetrics, setAiActiveMetrics] = useState<SearchChartMetricKey[]>([
    'clicks',
    'impressions',
  ]);
  const [aiCompareEnabled, setAiCompareEnabled] = useState(false);
  const [inventoryView, setInventoryView] = useState<InventoryView>('queries');
  const query = useQuery({
    ...siteGscQueryOptions(workspaceId, siteId, range),
    enabled: Boolean(workspaceId),
  });
  const reconnectRequired = query.data?.connectionStatus === 'reconnect_required';
  const sitemapHealth = useQuery({
    ...siteGscSitemapsQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && query.data?.linked && !reconnectRequired),
  });
  const anomaliesQuery = useQuery({
    ...siteGscAnomaliesQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && query.data?.linked),
  });
  const sync = useMutation({
    mutationFn: () => apiFetch(`/api/sites/${siteId}/gsc/sync`, { method: 'POST' }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: siteGscQueryOptions(workspaceId, siteId, range).queryKey,
      });
    },
  });

  if (query.isPending) {
    return <OrganicSearchLoading provider="google" />;
  }
  if (query.isError) {
    return (
      <DashboardError
        title="Google Search Console is unavailable"
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const data = query.data;
  if (!data.googleConnected) {
    return (
      <OrganicSearchSetupState
        provider="google"
        siteId={siteId}
        title="Connect Google Search Console"
        body="Authorize a Google account at Workspace scope, then link this product to its Search Console property."
      />
    );
  }
  if (!data.linked) {
    return (
      <OrganicSearchSetupState
        provider="google"
        siteId={siteId}
        title={
          reconnectRequired ? 'Reconnect Google Search Console' : 'Choose a Search Console property'
        }
        body={
          reconnectRequired
            ? `The Google authorization${data.googleEmail ? ` for ${data.googleEmail}` : ''} expired. Reconnect Google Search Console in Connect Apps to link a property.`
            : `The Workspace is connected${data.googleEmail ? ` as ${data.googleEmail}` : ''}. Link this product to the property that represents its production site.`
        }
      />
    );
  }

  const totals = data.totals!;
  const insightRows = Object.fromEntries(
    INSIGHT_TABS.map(([value]) => [value, (data[value] ?? []) as GscInsightRow[]]),
  ) as Record<(typeof INSIGHT_TABS)[number][0], GscInsightRow[]>;
  const rows = insightRows[insight];
  const totalSignals = Object.values(insightRows).reduce((sum, value) => sum + value.length, 0);
  const chartRows = data.timeSeries ?? [];
  const previousTimeSeries = data.previousTimeSeries ?? [];
  const ai = data.generativeAi;
  const aiTotals = ai?.totals ?? {
    clicks: 0,
    clicks_prev: 0,
    impressions: 0,
    impressions_prev: 0,
    avg_ctr: 0,
    avg_ctr_prev: 0,
    clicks_share: 0,
    impressions_share: 0,
  };
  const aiChartRows = ai?.timeSeries ?? [];
  const aiPreviousTimeSeries = ai?.previousTimeSeries ?? [];
  const aiHasActivity =
    aiTotals.clicks > 0 ||
    aiTotals.impressions > 0 ||
    aiChartRows.some((row) => row.clicks > 0 || row.impressions > 0);
  const inventoryRows: SearchInventoryItem[] =
    inventoryView === 'queries'
      ? (data.topQueries ?? []).map((row) => ({
          id: row.query,
          label: row.query,
          title: row.query,
          clicks: row.clicks,
          impressions: row.impressions,
          ctr: row.ctr,
          position: row.position,
          deltaClicks: row.delta_clicks,
        }))
      : inventoryView === 'aiPages'
        ? (ai?.topPages ?? []).map((row) => ({
            id: row.page,
            label: compactUrl(row.page),
            title: row.page,
            clicks: row.clicks,
            impressions: row.impressions,
            ctr: row.ctr,
            deltaClicks: row.delta_clicks,
          }))
        : (data.topPages ?? []).map((row) => ({
            id: row.page,
            label: compactUrl(row.page),
            title: row.page,
            clicks: row.clicks,
            impressions: row.impressions,
            ctr: row.ctr,
            position: row.position,
            deltaClicks: row.delta_clicks,
          }));
  const refreshing = query.isFetching && !sync.isPending;
  return (
    <div className="site-dashboard gsc-workbench organic-search-provider-view">
      <div className="gsc-status-line">
        <span className={reconnectRequired ? 'chip c-warn' : 'chip c-ok'}>
          {reconnectRequired ? 'Reconnect required' : 'Connected'}
        </span>
        <span>{data.link?.property}</span>
        <span className="gsc-status-spacer" />
        <span>
          {query.isPlaceholderData
            ? 'Updating selected period'
            : `Last sync ${formatTimestamp(data.link?.lastSyncAt)}`}
        </span>
        {reconnectRequired ? (
          <button
            className="gsc-sync-button"
            type="button"
            onClick={() => route.onOpenConnectAppsModal?.()}
          >
            Reconnect Google
          </button>
        ) : (
          <button
            className="gsc-sync-button"
            type="button"
            disabled={sync.isPending || refreshing}
            onClick={() => sync.mutate()}
          >
            <FiRefreshCw
              className={sync.isPending || refreshing ? 'spinning' : ''}
              aria-hidden="true"
            />
            {sync.isPending ? 'Syncing' : refreshing ? 'Refreshing' : 'Sync now'}
          </button>
        )}
      </div>
      {(reconnectRequired || data.link?.lastError || sync.isError) && (
        <div className="gsc-diagnostic" role="status">
          <strong>
            {reconnectRequired
              ? `Google authorization expired${data.googleEmail ? ` (${data.googleEmail})` : ''}`
              : 'Google Search Console sync is delayed'}
          </strong>
          <span>
            {reconnectRequired
              ? 'Showing cached Search Console data through your last sync. Reconnect Google Search Console in Connect Apps to resume daily sync.'
              : sync.error?.message || data.link?.lastError}
          </span>
        </div>
      )}

      <SearchKpiToggleStrip
        engine="google"
        ariaLabel="Google Search Console metrics"
        activeMetrics={activeMetrics}
        onToggleMetric={(metric) =>
          setActiveMetrics((current) => toggleActiveMetrics(current, metric, SEARCH_METRIC_KEYS))
        }
        items={[
          {
            metric: 'clicks',
            label: 'Organic clicks',
            value: formatCount(totals.clicks),
            detail: delta(totals.clicks, totals.clicks_prev),
            tone: totals.clicks >= totals.clicks_prev ? 'positive' : 'neutral',
          },
          {
            metric: 'impressions',
            label: 'Impressions',
            value: formatCount(totals.impressions),
            detail: delta(totals.impressions, totals.impressions_prev),
            tone: totals.impressions >= totals.impressions_prev ? 'positive' : 'neutral',
          },
          {
            metric: 'ctr',
            label: 'Average CTR',
            value: formatPercent(totals.avg_ctr ?? 0),
            detail: pointDelta(totals.avg_ctr ?? 0, totals.avg_ctr_prev ?? 0, true),
            tone: (totals.avg_ctr ?? 0) >= (totals.avg_ctr_prev ?? 0) ? 'positive' : 'neutral',
          },
          {
            metric: 'position',
            label: 'Average position',
            value: (totals.avg_position ?? 0).toFixed(1),
            detail: pointDelta(totals.avg_position ?? 0, totals.avg_position_prev ?? 0, false),
            tone:
              (totals.avg_position ?? 0) <= (totals.avg_position_prev ?? 0)
                ? 'positive'
                : 'neutral',
          },
        ]}
      />

      <GscAnomaliesPanel
        report={anomaliesQuery.data}
        isPending={anomaliesQuery.isPending}
        isError={anomaliesQuery.isError}
        error={anomaliesQuery.error}
        isFetching={anomaliesQuery.isFetching}
        onRefresh={() => void anomaliesQuery.refetch()}
      />

      {!reconnectRequired && (
        <GscSitemapHealthPanel
          health={sitemapHealth.data}
          isPending={sitemapHealth.isPending}
          onRetry={() => void sitemapHealth.refetch()}
        />
      )}

      <DashboardPanel
        title="Search performance"
        description="Google-reported clicks and impressions. Data normally trails by 2-3 days."
        action={
          chartRows.length > 0 ? (
            <div className="dashboard-panel-actions">
              <SearchActiveLegend
                activeMetrics={activeMetrics}
                engine="google"
                comparing={compareEnabled && previousTimeSeries.length > 0}
              />
              {previousTimeSeries.length > 0 && (
                <SearchCompareToggle checked={compareEnabled} onChange={setCompareEnabled} />
              )}
            </div>
          ) : undefined
        }
      >
        <SearchPerformanceChart
          rows={chartRows}
          previousRows={previousTimeSeries}
          currentStartDate={data.from}
          previousStartDate={data.previousFrom}
          activeMetrics={activeMetrics}
          availableMetrics={SEARCH_METRIC_KEYS}
          engine="google"
          compareEnabled={compareEnabled}
          onCompareChange={setCompareEnabled}
          ariaLabel="Daily Google Search Console performance"
          railAriaLabel="Search performance summary"
          railKicker="Recent signal"
          extraInsight={{
            label: 'Named query coverage',
            value: formatPercent(1 - (data.anonymized?.impressions_pct ?? 0)),
            detail: 'Google hides the remaining query detail',
          }}
        />
      </DashboardPanel>

      <DashboardPanel
        title="AI Search"
        description="Google AI Overviews and AI Mode traffic (included in overall totals, available since May 18, 2026)."
        action={
          ai?.hasSyncedData && aiHasActivity ? (
            <div className="dashboard-panel-actions">
              <SearchActiveLegend
                activeMetrics={aiActiveMetrics}
                engine="google-ai"
                comparing={aiCompareEnabled && aiPreviousTimeSeries.length > 0}
              />
              {aiPreviousTimeSeries.length > 0 && (
                <SearchCompareToggle checked={aiCompareEnabled} onChange={setAiCompareEnabled} />
              )}
            </div>
          ) : undefined
        }
      >
        {!ai?.hasSyncedData ? (
          <div className="state gsc-inventory-empty">
            No AI Search data synced yet. Click Sync now to pull AI Overviews and AI Mode metrics.
          </div>
        ) : !aiHasActivity ? (
          <div className="state gsc-inventory-empty">
            No AI Search activity reported in this period.
          </div>
        ) : (
          <>
            <div style={{ padding: '14px 18px 0' }}>
              <SearchKpiToggleStrip
                engine="google-ai"
                ariaLabel="AI Search metrics"
                activeMetrics={aiActiveMetrics}
                onToggleMetric={(metric) =>
                  setAiActiveMetrics((current) =>
                    toggleActiveMetrics(current, metric, AI_SEARCH_METRIC_KEYS),
                  )
                }
                items={[
                  {
                    metric: 'clicks',
                    label: 'AI clicks',
                    value: formatCount(aiTotals.clicks),
                    detail: delta(aiTotals.clicks, aiTotals.clicks_prev),
                    tone: aiTotals.clicks >= aiTotals.clicks_prev ? 'positive' : 'neutral',
                  },
                  {
                    metric: 'impressions',
                    label: 'AI impressions',
                    value: formatCount(aiTotals.impressions),
                    detail: delta(aiTotals.impressions, aiTotals.impressions_prev),
                    tone:
                      aiTotals.impressions >= aiTotals.impressions_prev ? 'positive' : 'neutral',
                  },
                  {
                    metric: 'ctr',
                    label: 'AI CTR',
                    value: formatPercent(aiTotals.avg_ctr),
                    detail: pointDelta(aiTotals.avg_ctr, aiTotals.avg_ctr_prev, true),
                    tone: aiTotals.avg_ctr >= aiTotals.avg_ctr_prev ? 'positive' : 'neutral',
                  },
                ]}
              />
            </div>
            <SearchPerformanceChart
              rows={aiChartRows}
              previousRows={aiPreviousTimeSeries}
              currentStartDate={data.from}
              previousStartDate={data.previousFrom}
              activeMetrics={aiActiveMetrics}
              availableMetrics={AI_SEARCH_METRIC_KEYS}
              engine="google-ai"
              compareEnabled={aiCompareEnabled}
              onCompareChange={setAiCompareEnabled}
              ariaLabel="Daily Google AI Search performance"
              railAriaLabel="AI Search summary"
              railKicker="AI Search signal"
              extraInsight={{
                label: 'Share of organic',
                value: `${formatPercent(aiTotals.clicks_share)} clicks`,
                detail: `${formatPercent(aiTotals.impressions_share)} impressions · ${formatPercent(aiTotals.avg_ctr)} AI CTR (${pointDelta(aiTotals.avg_ctr, aiTotals.avg_ctr_prev, true)})`,
              }}
            />
          </>
        )}
      </DashboardPanel>

      <DashboardPanel
        className={`gsc-opportunities-panel${totalSignals === 0 ? ' is-empty' : ''}`}
        title="Search opportunities"
        description="Priority movements between the current and previous period."
        action={<PeriodBadge>{formatCount(totalSignals)} signals</PeriodBadge>}
      >
        {totalSignals === 0 ? (
          <div className="gsc-opportunity-empty">
            <strong>No priority movements in this period</strong>
            <span>
              New winners, quick wins, and declines will appear here after the next reported change.
            </span>
          </div>
        ) : (
          <>
            <div className="segmented-tabs" role="tablist" aria-label="Search insights">
              {INSIGHT_TABS.map(([value, label]) => (
                <button
                  type="button"
                  role="tab"
                  aria-selected={insight === value}
                  className={insight === value ? 'active' : ''}
                  onClick={() => setInsight(value)}
                  key={value}
                >
                  {label}
                  <span className="segmented-tab-count">
                    {formatCount(insightRows[value].length)}
                  </span>
                </button>
              ))}
            </div>
            <GscInsightTable
              rows={rows}
              onSelect={(keyword) => setSelection({ type: 'keyword', value: keyword })}
            />
          </>
        )}
      </DashboardPanel>

      <DashboardPanel
        title="Search inventory"
        description="Queries and pages with the largest organic footprint. Select a row for its dimensions."
        action={
          <ChartViewSwitch<InventoryView>
            value={inventoryView}
            options={INVENTORY_VIEWS}
            onChange={setInventoryView}
            label="Search inventory view"
          />
        }
      >
        <SearchInventoryTable
          key={inventoryView}
          rows={inventoryRows}
          itemLabel={inventoryView === 'queries' ? 'Query' : 'Page'}
          emptyMessage={`No ${inventoryView === 'aiPages' ? 'AI pages' : inventoryView} reported in this period.`}
          searchPlaceholder={inventoryView === 'queries' ? 'Filter queries' : 'Filter pages'}
          showPosition={inventoryView !== 'aiPages'}
          showShare
          totalImpressions={inventoryView === 'aiPages' ? aiTotals.impressions : totals.impressions}
          defaultPageSize={10}
          onSelectRow={(row) =>
            setSelection({
              type: inventoryView === 'queries' ? 'keyword' : 'page',
              value: row.id,
            })
          }
        />
      </DashboardPanel>

      <SplitPanel
        title="Demand mix"
        description="How much discovery comes from brand demand and where pages rank."
        leftTitle="Brand split"
        left={
          <RankedList
            total={totals.impressions}
            rows={[
              {
                label: 'Branded',
                value: data.branded?.impressions ?? 0,
                detail: `${formatCount(data.branded?.queries ?? 0)} queries · ${formatCount(data.branded?.clicks ?? 0)} clicks · ${formatPercent(data.branded?.ctr ?? 0)} CTR`,
              },
              {
                label: 'Non-branded',
                value: data.nonBranded?.impressions ?? 0,
                detail: `${formatCount(data.nonBranded?.queries ?? 0)} queries · ${formatCount(data.nonBranded?.clicks ?? 0)} clicks · ${formatPercent(data.nonBranded?.ctr ?? 0)} CTR`,
              },
              {
                label: 'Anonymized',
                value: data.anonymized?.impressions ?? 0,
                detail: `${formatCount(data.anonymized?.clicks ?? 0)} clicks · query detail hidden by Google`,
              },
            ]}
            labelHeader="Segment"
            valueLabel="Impressions"
            shareLabel="Share"
          />
        }
        rightTitle="Ranking distribution"
        right={
          <RankedList
            rows={(data.positionBuckets ?? []).map((row) => ({
              label: row.label,
              value: row.queries,
              detail: `${formatCount(row.clicks)} clicks · ${formatCount(row.impressions)} impressions`,
            }))}
            labelHeader="Position"
            valueLabel="Queries"
          />
        }
      />

      <SplitPanel
        title="Audience context"
        description="Organic demand split by device and country."
        leftTitle="Devices"
        left={
          <RankedList
            total={totals.clicks}
            rows={(data.devices ?? []).map((row) => ({
              label: row.device,
              value: row.clicks,
              detail: `${formatCount(row.impressions)} impressions`,
              icon: <TechIcon type="device" name={row.device} />,
            }))}
            labelHeader="Device"
            valueLabel="Clicks"
            shareLabel="Share"
          />
        }
        rightTitle="Countries"
        right={
          <RankedList
            total={totals.clicks}
            rows={(data.topCountries ?? []).slice(0, 10).map((row) => ({
              label: countryName(row.country_code || row.country),
              value: row.clicks,
              detail: `${formatCount(row.impressions)} impressions`,
              icon: <CountryFlag code={row.country_code} />,
            }))}
            labelHeader="Country"
            valueLabel="Clicks"
            shareLabel="Share"
          />
        }
      />
      {selection && (
        <GscDrilldown
          workspaceId={workspaceId}
          siteId={siteId}
          range={range}
          selection={selection}
          onClose={() => setSelection(null)}
        />
      )}
    </div>
  );
}

function GscInsightTable({
  rows,
  onSelect,
}: {
  rows: GscInsightRow[];
  onSelect: (keyword: string) => void;
}) {
  if (rows.length === 0) return <div className="state">No queries match this signal.</div>;
  return (
    <div className="arcops-data-table">
      <table className="gsc-table">
        <thead>
          <tr>
            <th>Query</th>
            <th className="num">Clicks</th>
            <th className="num">Impressions</th>
            <th className="num">CTR</th>
            <th className="num">Position</th>
            <th className="num">Click change</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr className="clickable-table-row" key={row.query}>
              <td>
                <button
                  type="button"
                  className="table-row-trigger"
                  onClick={() => onSelect(row.query)}
                >
                  {row.query}
                </button>
              </td>
              <td className="num">{formatCount(row.clicks_28d)}</td>
              <td className="num">{formatCount(row.impressions_28d)}</td>
              <td className="num">{formatPercent(row.ctr_28d)}</td>
              <td className="num">{row.position_28d.toFixed(1)}</td>
              <td
                className={`num ${row.delta_clicks > 0 ? 'dashboard-tone-positive' : row.delta_clicks < 0 ? 'dashboard-tone-warning' : ''}`}
              >
                {row.delta_clicks > 0 ? '+' : ''}
                {row.delta_clicks}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function GscSitemapHealthPanel({
  health,
  isPending,
  onRetry,
}: {
  health: GscSitemapPayload | undefined;
  isPending: boolean;
  onRetry: () => void;
}) {
  if (isPending) {
    return (
      <DashboardPanel
        title="Sitemap health"
        description="Processing and issue status reported by Google Search Console."
      >
        <div aria-label="Loading Google sitemap health" aria-busy="true">
          <OrganicSearchHealthLoading />
        </div>
      </DashboardPanel>
    );
  }
  if (!health || health.status === 'unavailable') {
    return (
      <DashboardPanel
        title="Sitemap health"
        description="Processing and issue status reported by Google Search Console."
      >
        <DashboardError title="Google sitemap health is unavailable" onRetry={onRetry} />
      </DashboardPanel>
    );
  }

  const issueRows = health.rows.filter(
    (row) => row.errors > 0 || row.warnings > 0 || row.isPending,
  );
  const needsAttention =
    health.totals.errors > 0 || health.totals.warnings > 0 || health.totals.pending > 0;
  return (
    <DashboardPanel
      className="gsc-sitemap-health-panel"
      title="Sitemap health"
      description="Processing and issue status reported by Google Search Console."
      action={<PeriodBadge>Checked {formatTimestamp(health.checkedAt)}</PeriodBadge>}
    >
      <div className="search-health-status">
        <IntegrationStatus
          variant={needsAttention ? 'warning' : 'success'}
          label={needsAttention ? 'Needs attention' : 'Healthy'}
        />
        <div>
          <strong>
            {needsAttention
              ? `${formatCount(issueRows.length)} ${issueRows.length === 1 ? 'sitemap needs' : 'sitemaps need'} review`
              : 'No sitemap issues reported'}
          </strong>
          <span>
            {health.totals.pending > 0
              ? `${formatCount(health.totals.pending)} still processing`
              : `${formatCount(health.totals.sitemaps)} submitted ${health.totals.sitemaps === 1 ? 'sitemap' : 'sitemaps'} checked`}
          </span>
        </div>
      </div>
      <dl className="search-health-facts">
        <div>
          <dt>Sitemaps</dt>
          <dd>{formatCount(health.totals.sitemaps)}</dd>
        </div>
        <div>
          <dt>Submitted URLs</dt>
          <dd>{formatCount(health.totals.submittedUrls)}</dd>
        </div>
        <div data-tone={health.totals.errors > 0 ? 'warning' : 'neutral'}>
          <dt>Errors</dt>
          <dd>{formatCount(health.totals.errors)}</dd>
        </div>
        <div data-tone={health.totals.warnings > 0 ? 'warning' : 'neutral'}>
          <dt>Warnings</dt>
          <dd>{formatCount(health.totals.warnings)}</dd>
        </div>
      </dl>
      {issueRows.length > 0 && (
        <div className="arcops-data-table search-health-table-wrap">
          <table className="gsc-sitemap-table">
            <thead>
              <tr>
                <th>Sitemap</th>
                <th>Status</th>
                <th className="num">Errors</th>
                <th className="num">Warnings</th>
              </tr>
            </thead>
            <tbody>
              {issueRows.map((row) => (
                <tr key={row.path}>
                  <td title={row.path}>{compactUrl(row.path)}</td>
                  <td>{row.isPending ? 'Processing' : 'Processed'}</td>
                  <td className="num">{formatCount(row.errors)}</td>
                  <td className="num">{formatCount(row.warnings)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </DashboardPanel>
  );
}

function GscAnomaliesPanel({
  report,
  isPending,
  isError,
  error,
  isFetching,
  onRefresh,
}: {
  report: GscAnomaliesReport | undefined;
  isPending: boolean;
  isError: boolean;
  error: Error | null;
  isFetching: boolean;
  onRefresh: () => void;
}) {
  if (isPending) {
    return (
      <DashboardPanel
        title="Search anomaly monitor"
        description="Checks 7d vs 28d traffic drops and live URL HTTP / canonical / noindex status."
      >
        <div className="state">Checking Search Console and URL health signals…</div>
      </DashboardPanel>
    );
  }
  if (isError || !report) {
    return (
      <DashboardPanel
        title="Search anomaly monitor"
        description="Checks 7d vs 28d traffic drops and live URL HTTP / canonical / noindex status."
      >
        <DashboardError
          title="Anomaly check unavailable"
          error={error ?? new Error('Unable to load GSC anomaly report.')}
          onRetry={onRefresh}
        />
      </DashboardPanel>
    );
  }

  const hasCritical = report.anomalies.some((item) => item.severity === 'critical');
  const hasAnomalies = report.anomalies.length > 0;
  const variant = hasCritical ? 'error' : hasAnomalies ? 'warning' : 'success';

  return (
    <DashboardPanel
      className="gsc-sitemap-health-panel"
      title="Search anomaly monitor"
      description="Deterministic 7d vs 28d weekly-normalized drops and live key-URL HTTP / canonical / noindex checks."
      action={
        <div className="dashboard-panel-actions">
          <button
            className="gsc-sync-button"
            type="button"
            disabled={isFetching}
            onClick={onRefresh}
          >
            <FiRefreshCw className={isFetching ? 'spinning' : ''} aria-hidden="true" />
            {isFetching ? 'Checking' : 'Re-check'}
          </button>
        </div>
      }
    >
      <div className="search-health-status">
        <IntegrationStatus
          variant={variant}
          label={
            hasAnomalies
              ? `${formatCount(report.anomalies.length)} ${report.anomalies.length === 1 ? 'alert' : 'alerts'}`
              : 'Healthy'
          }
        />
        <div>
          <strong>
            {hasAnomalies
              ? `${formatCount(report.anomalies.length)} search or indexability ${report.anomalies.length === 1 ? 'anomaly' : 'anomalies'} detected`
              : 'No traffic drops or indexability regressions detected'}
          </strong>
          <span>
            {report.anchor_date
              ? `7d window anchored at ${report.anchor_date} vs ${report.metrics.baseline_days}d baseline (threshold -${report.thresholds.drop_pct}%)`
              : 'Waiting for baseline Search Console daily totals'}
          </span>
        </div>
      </div>

      <dl className="search-health-facts">
        <div
          data-tone={
            report.anomalies.some((a) => a.metric === 'gsc_clicks_drop_7d_vs_28d')
              ? 'warning'
              : 'neutral'
          }
        >
          <dt>7d Clicks</dt>
          <dd>
            {formatCount(report.metrics.recent_7d.clicks)}
            {report.metrics.clicks_change_pct !== null
              ? ` (${report.metrics.clicks_change_pct > 0 ? '+' : ''}${report.metrics.clicks_change_pct.toFixed(1)}%)`
              : ''}
          </dd>
        </div>
        <div
          data-tone={
            report.anomalies.some((a) => a.metric === 'gsc_impressions_drop_7d_vs_28d')
              ? 'warning'
              : 'neutral'
          }
        >
          <dt>7d Impressions</dt>
          <dd>
            {formatCount(report.metrics.recent_7d.impressions)}
            {report.metrics.impressions_change_pct !== null
              ? ` (${report.metrics.impressions_change_pct > 0 ? '+' : ''}${report.metrics.impressions_change_pct.toFixed(1)}%)`
              : ''}
          </dd>
        </div>
        <div>
          <dt>URLs checked</dt>
          <dd>{formatCount(report.urls_checked.length)}</dd>
        </div>
        <div data-tone={hasAnomalies ? 'warning' : 'neutral'}>
          <dt>Anomalies</dt>
          <dd>{formatCount(report.anomalies.length)}</dd>
        </div>
      </dl>

      {hasAnomalies && (
        <div className="arcops-data-table search-health-table-wrap">
          <table className="gsc-sitemap-table">
            <thead>
              <tr>
                <th>Severity</th>
                <th>Signal</th>
                <th>Observed</th>
                <th>Target</th>
                <th>Detail</th>
              </tr>
            </thead>
            <tbody>
              {report.anomalies.map((item, idx) => (
                <tr key={`${item.metric}-${item.url ?? idx}`}>
                  <td>
                    <span className={item.severity === 'critical' ? 'chip c-bad' : 'chip c-warn'}>
                      {item.severity}
                    </span>
                  </td>
                  <td>{item.metric}</td>
                  <td>{item.observed}</td>
                  <td title={item.url ?? undefined}>
                    {item.url ? compactUrl(item.url) : 'Site-wide'}
                  </td>
                  <td>{item.detail}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </DashboardPanel>
  );
}

function delta(current: number, previous: number): string {
  if (!previous) return current ? 'New in this period' : 'No change';
  const value = ((current - previous) / previous) * 100;
  return `${value > 0 ? '+' : ''}${value.toFixed(1)}% vs previous period`;
}

function pointDelta(current: number, previous: number, higherIsBetter: boolean): string {
  const value = current - previous;
  if (!Number.isFinite(value) || Math.abs(value) < 0.0005) return 'Flat vs previous period';
  const improved = higherIsBetter ? value > 0 : value < 0;
  return `${improved ? 'Improved' : 'Moved'} ${Math.abs(value).toFixed(higherIsBetter ? 2 : 1)}`;
}

function compactUrl(value: string): string {
  try {
    const url = new URL(value);
    return `${url.pathname}${url.search}`;
  } catch {
    return value;
  }
}

function countryName(value: string): string {
  if (!/^[a-z]{2}$/i.test(value)) return value || 'Unknown';
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(value.toUpperCase()) || value;
  } catch {
    return value;
  }
}

function formatTimestamp(value: string | null | undefined): string {
  if (!value) return 'pending';
  return new Date(value).toLocaleString();
}
