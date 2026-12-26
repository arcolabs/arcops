import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ActivityIcon as FiActivity, XIcon as FiX } from '@phosphor-icons/react';

import {
  ChartEmpty,
  ChartViewSwitch,
  formatBucketHeading,
  formatBucketLabel,
  formatCompactMoneyCents,
  formatCompactNumber,
} from '@/ui/chart-utils';
import { Button } from '@cloudflare/kumo/components/button';

import { ArcopsEChart, type ArcopsEChartOption, trendAxisPointer } from '@/ui/echart';
import type { AnalyticsRange } from '@/ui/analytics-range';
import {
  DashboardError,
  DashboardLoading,
  DashboardMetric,
  DashboardPanel,
  DashboardStateNotice,
} from '@/ui/dashboard';
import { formatCount, formatMoneyCard, formatRelative } from '@/ui/format';
import {
  siteAnalyticsQueryOptions,
  siteRealtimeQueryOptions,
  sitesQueryOptions,
  type AnalyticsFilters,
} from '@/ui/query-options';
import { changeTone, countryName, duration, RankedList, signedPercent, SplitPanel } from './shared';
import { ChannelIcon, TechIcon } from '@/ui/semantic-icon';
import { DataFastJourneyPanel, type VisitorJourneyTab } from './datafast-widgets';
import { FlowView } from './flow-view';
import { VisitorJourneyDrawer } from './visitor-journey-drawer';
import { GeographyPanel } from './geography-panel';

export function AnalyticsView({
  workspaceId,
  siteId,
  range,
  source,
  readOnly = false,
  includeRevenue = true,
  trackerLastEventAtOverride,
  onOpenConnections,
}: {
  workspaceId: string;
  siteId: number;
  range: AnalyticsRange;
  source?: 'tracker' | 'ga4';
  readOnly?: boolean;
  includeRevenue?: boolean;
  trackerLastEventAtOverride?: string | null;
  onOpenConnections?: (provider?: string) => void;
}) {
  const [filters, setFilters] = useState<AnalyticsFilters>({});
  const effectiveFilters = source === 'ga4' ? {} : filters;
  const [journeyTab, setJourneyTab] = useState<VisitorJourneyTab | undefined>(undefined);
  // A live visitor is worth inspecting before they convert, so the list opens
  // the same journey drawer Revenue opens from a payment.
  const [journeyVisitorId, setJourneyVisitorId] = useState<string | null>(null);
  const [trendView, setTrendView] = useState<'audience' | 'conversions'>('audience');
  const analytics = useQuery({
    ...siteAnalyticsQueryOptions(workspaceId, siteId, effectiveFilters, range, source),
    enabled: Boolean(workspaceId),
  });
  const realtime = useQuery({
    ...siteRealtimeQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId),
  });
  // The sites inventory already carries the server's own statement about whether
  // Arcops Tracker has ever reported for this Product, so the panel can tell
  // "the source is silent" from "this range is quiet" without another endpoint.
  const siteInventory = useQuery({
    ...sitesQueryOptions(workspaceId, false),
    enabled: Boolean(workspaceId && !readOnly),
  });
  const trackerLastEventAt =
    trackerLastEventAtOverride !== undefined
      ? trackerLastEventAtOverride
      : (siteInventory.data?.sites.find((candidate) => candidate.id === siteId)?.last_event_at ??
        null);
  // Who is on the site right now, so the geography map can switch tense.
  const liveByCountry = Object.entries(
    (realtime.data?.users ?? []).reduce<Record<string, number>>((acc, user) => {
      if (!user.country) return acc;
      acc[user.country] = (acc[user.country] ?? 0) + 1;
      return acc;
    }, {}),
  ).map(([name, count]) => ({ name, count }));

  if (analytics.isPending) {
    return (
      <DashboardLoading
        title="Product analytics"
        description="Follow audience quality, product engagement, conversions, and active users."
        metrics={6}
        panels={4}
        showHeader={false}
      />
    );
  }
  if (analytics.isError) {
    return (
      <DashboardError
        title="Analytics is unavailable"
        error={analytics.error}
        onRetry={() => void analytics.refetch()}
      />
    );
  }

  const data = analytics.data;
  const activeFilters = Object.entries(effectiveFilters).filter(
    (entry): entry is [keyof AnalyticsFilters, string] => Boolean(entry[1]),
  );
  // "Nothing arrived to measure" is not "we measured zero": an all-zero window
  // means the tracker is silent, the range predates its first event, or a filter
  // excluded everything. Rendering the metrics anyway would report a measurement
  // that never happened, so the whole measurement surface is replaced below.
  const isEmptyWindow =
    data.current.visitors === 0 && data.current.sessions === 0 && data.current.pageViews === 0;
  if (isEmptyWindow) {
    const filtered = activeFilters.length > 0;
    return (
      <div className="site-dashboard">
        <DashboardStateNotice
          title={
            filtered
              ? 'No activity matches these filters.'
              : trackerLastEventAt
                ? 'No product activity in this range.'
                : 'No traffic recorded yet.'
          }
          body={
            filtered
              ? 'The numbers are hidden because every session in this range was excluded. Clear the filters or widen the range.'
              : trackerLastEventAt
                ? 'Arcops Tracker is connected, but no visitors landed in the selected range.'
                : 'Install the first-party Arcops Tracker (t.js) or connect Google Analytics 4 to track live visitors, acquisition channels, and conversion journeys.'
          }
          detail={
            !filtered && trackerLastEventAt
              ? `Last event ${formatRelative(trackerLastEventAt)}`
              : undefined
          }
          action={
            filtered ? (
              <Button variant="secondary" size="sm" type="button" onClick={() => setFilters({})}>
                Clear all filters
              </Button>
            ) : onOpenConnections ? (
              <Button
                variant="secondary"
                size="sm"
                type="button"
                onClick={() => onOpenConnections('arcops_tracker')}
              >
                Connect Analytics
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  }
  const conversions = data.conversions.totals;
  const referrals = data.referrals ?? {
    totals: { clicks: 0, visitors: 0, sessions: 0, clickRate: 0 },
    byTarget: [],
    byPlacement: [],
    timeSeries: [],
  };
  const showReferralMetrics = !includeRevenue || referrals.totals.clicks > 0;
  const trendData = trendView === 'audience' ? data.timeSeries : data.conversions.timeSeries;
  const trendGranularity = data.granularity;
  const trendChartOption: ArcopsEChartOption = {
    grid: {
      top: 36,
      right: trendView === 'conversions' ? 64 : 18,
      bottom: 28,
      left: 48,
    },
    legend: {
      top: 0,
      left: 0,
      icon: 'roundRect',
      itemWidth: 10,
      itemHeight: 10,
      textStyle: { color: 'var(--text-2)' },
    },
    tooltip: {
      trigger: 'axis',
      axisPointer: trendAxisPointer(),
      borderColor: 'var(--border-strong)',
      backgroundColor: 'var(--surface)',
      textStyle: { color: 'var(--text)' },
      formatter: (params: unknown) => {
        const points = (Array.isArray(params) ? params : [params]) as Array<{
          marker: string;
          seriesName: string;
          value: number;
          axisValue: string;
        }>;
        const rows = points.map((point) => {
          const value =
            point.seriesName === 'Revenue'
              ? formatMoneyCard(point.value)
              : formatCompactNumber(point.value);
          return `<div>${point.marker} ${point.seriesName}: <strong>${value}</strong></div>`;
        });
        return `<div style="font-weight:600">${formatBucketHeading(points[0]?.axisValue ?? '', trendGranularity)}</div>${rows.join('')}`;
      },
    },
    xAxis: {
      type: 'category',
      data: trendData.map((row) => row.date),
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        color: 'var(--text-2)',
        hideOverlap: true,
        formatter: (value: string) => formatBucketLabel(value, trendGranularity),
      },
    },
    yAxis: [
      {
        type: 'value',
        min: 0,
        splitLine: { lineStyle: { color: 'var(--border-soft)' } },
        axisLabel: {
          color: 'var(--text-2)',
          formatter: (value: number) => formatCompactNumber(value),
        },
      },
      ...(trendView === 'conversions'
        ? [
            {
              type: 'value' as const,
              min: 0,
              position: 'right' as const,
              splitLine: { show: false },
              axisLabel: {
                color: 'var(--text-2)',
                formatter: (value: number) => formatCompactMoneyCents(value),
              },
            },
          ]
        : []),
    ],
    series:
      trendView === 'audience'
        ? [
            {
              type: 'line',
              name: 'Visitors',
              data: data.timeSeries.map((row) => row.visitors),
              smooth: true,
              showSymbol: false,
              lineStyle: { color: '#18181b', width: 2.2 },
              itemStyle: { color: '#18181b' },
              areaStyle: { color: 'rgba(24, 24, 27, 0.06)' },
            },
            {
              type: 'line',
              name: 'Pageviews',
              data: data.timeSeries.map((row) => row.page_views),
              smooth: true,
              showSymbol: false,
              lineStyle: { color: '#71717a', width: 1.6, type: 'dashed' },
              itemStyle: { color: '#71717a' },
            },
          ]
        : [
            {
              type: 'line',
              name: 'Conversions',
              data: data.conversions.timeSeries.map((row) => row.conversions),
              smooth: true,
              showSymbol: false,
              lineStyle: { color: '#18181b', width: 2.2 },
              itemStyle: { color: '#18181b' },
              areaStyle: { color: 'rgba(24, 24, 27, 0.06)' },
            },
            {
              type: 'line',
              name: 'Revenue',
              yAxisIndex: 1,
              data: data.conversions.timeSeries.map((row) => row.revenue),
              smooth: true,
              showSymbol: false,
              lineStyle: { color: '#71717a', width: 1.6, type: 'dashed' },
              itemStyle: { color: '#71717a' },
            },
          ],
  };
  return (
    <div className="site-dashboard">
      {activeFilters.length > 0 && (
        <div className="analytics-filter-bar">
          <span>Filtered by</span>
          {activeFilters.map(([key, value]) => (
            <button
              type="button"
              onClick={() =>
                setFilters((current) => {
                  const next = { ...current };
                  delete next[key];
                  return next;
                })
              }
              key={key}
            >
              <small>{filterLabel(key)}</small>
              {key === 'country' ? countryName(value) : value}
              <FiX aria-hidden="true" />
            </button>
          ))}
          <button className="analytics-filter-clear" type="button" onClick={() => setFilters({})}>
            Clear all
          </button>
        </div>
      )}
      <div className="dashboard-metrics dashboard-metrics-six">
        <DashboardMetric
          label="Visitors"
          definitionId="visitors"
          value={formatCount(data.current.visitors)}
          detail={signedPercent(data.changes.visitors)}
          tone={changeTone(data.changes.visitors)}
        />
        <DashboardMetric
          label="Sessions"
          definitionId="sessions"
          value={formatCount(data.current.sessions)}
          detail={signedPercent(data.changes.sessions)}
          tone={changeTone(data.changes.sessions)}
        />
        <DashboardMetric
          label="Pageviews"
          definitionId="pageviews"
          value={formatCount(data.current.pageViews)}
          detail={signedPercent(data.changes.pageViews)}
          tone={changeTone(data.changes.pageViews)}
        />
        <DashboardMetric
          label="Bounce rate"
          definitionId="bounceRate"
          value={`${data.current.bounceRate.toFixed(1)}%`}
          detail={signedPercent(data.changes.bounceRate, true)}
          tone={changeTone(data.changes.bounceRate, 'down')}
        />
        <DashboardMetric
          label="Avg. duration"
          definitionId="avgDuration"
          value={duration(data.current.avgDuration)}
          detail={signedPercent(data.changes.avgDuration)}
          tone={changeTone(data.changes.avgDuration)}
        />
        <DashboardMetric
          label="Live visitors"
          definitionId="liveVisitors"
          value={
            realtime.isPending
              ? 'Loading'
              : realtime.isError
                ? 'Unavailable'
                : formatCount(realtime.data?.count ?? 0)
          }
          detail={
            realtime.isError
              ? 'Realtime data could not be loaded'
              : 'Active in last 5m · auto-updates'
          }
          tone={(realtime.data?.count ?? 0) > 0 ? 'positive' : 'neutral'}
          onClick={
            realtime.isError
              ? undefined
              : () => {
                  setJourneyTab('online');
                  document
                    .getElementById('visitor-journeys-workbench')
                    ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }
          }
        />
      </div>

      {journeyVisitorId && (
        <VisitorJourneyDrawer
          workspaceId={workspaceId}
          siteId={siteId}
          visitorId={journeyVisitorId}
          includeRevenue={includeRevenue}
          onClose={() => setJourneyVisitorId(null)}
        />
      )}

      <DashboardPanel
        title={trendView === 'audience' ? 'Audience trend' : 'Conversion trend'}
        description={
          trendView === 'audience'
            ? 'Daily traffic volume with visits separated from page consumption.'
            : 'Daily conversions and attributed revenue on independent scales.'
        }
        action={
          includeRevenue ? (
            <div className="dashboard-panel-actions">
              <ChartViewSwitch<'audience' | 'conversions'>
                value={trendView}
                options={[
                  { value: 'audience', label: 'Audience' },
                  { value: 'conversions', label: 'Conversions' },
                ]}
                onChange={setTrendView}
              />
            </div>
          ) : undefined
        }
      >
        {trendData.length === 0 ? (
          <ChartEmpty />
        ) : (
          <ArcopsEChart
            option={trendChartOption}
            ariaLabel={
              trendView === 'audience'
                ? 'Daily audience trend'
                : 'Daily conversions and revenue trend'
            }
          />
        )}
      </DashboardPanel>

      <div id="visitor-journeys-workbench">
        <DashboardPanel
          title={includeRevenue ? 'Visitor & customer journeys' : 'Live & recent visitor journeys'}
          description={
            includeRevenue
              ? 'Real-time online presence, high-intent sessions, and attributed customer paths.'
              : 'Real-time online presence, high-intent sessions, and recent visitor paths.'
          }
          action={
            <span className="realtime-status">
              <FiActivity aria-hidden="true" /> Live · 15s refresh
            </span>
          }
        >
          <DataFastJourneyPanel
            workspaceId={workspaceId}
            siteId={siteId}
            range={range}
            filters={filters}
            includeRevenue={includeRevenue}
            activeTab={journeyTab}
            onTabChange={setJourneyTab}
          />
        </DashboardPanel>
      </div>

      <FlowView
        workspaceId={workspaceId}
        siteId={siteId}
        range={range}
        includeRevenue={includeRevenue}
      />

      <div className="dashboard-metrics">
        {showReferralMetrics && (
          <DashboardMetric
            label="Referred visitors"
            value={formatCount(referrals.totals.visitors)}
            detail={`${referrals.totals.clickRate.toFixed(2)}% of visitors clicked shop`}
            tone={referrals.totals.visitors > 0 ? 'positive' : 'neutral'}
          />
        )}
        {showReferralMetrics && (
          <DashboardMetric
            label="Outbound shop clicks"
            value={formatCount(referrals.totals.clicks)}
            detail={`Across ${formatCount(referrals.totals.sessions)} sessions`}
            tone={referrals.totals.clicks > 0 ? 'positive' : 'neutral'}
          />
        )}
        {(includeRevenue || conversions.conversions > 0) && (
          <DashboardMetric
            label="Conversions"
            definitionId="conversions"
            value={formatCount(conversions.conversions)}
            detail={`${conversions.conversionRate.toFixed(2)}% of sessions`}
          />
        )}
        {includeRevenue && (
          <DashboardMetric
            label="Attributed revenue"
            definitionId="attributedRevenue"
            value={formatMoneyCard(conversions.revenue)}
            detail="From tracked conversions"
          />
        )}
        {includeRevenue && (
          <DashboardMetric
            label="Average order"
            definitionId="averageOrder"
            value={formatMoneyCard(conversions.avgValue)}
            detail="Revenue per conversion"
          />
        )}
        <DashboardMetric
          label="Tracked sources"
          definitionId="trackedSources"
          value={formatCount(data.sources.length)}
          detail="Acquisition channels with visits"
        />
      </div>

      {showReferralMetrics && (
        <SplitPanel
          title="Outbound Shop Referrals"
          description="Visitors and clicks referred to partner shop products and placements."
          leftTitle="Clicked shop products & destinations"
          left={
            <RankedList
              total={Math.max(referrals.totals.clicks, 1)}
              rows={referrals.byTarget.slice(0, 10).map((row) => ({
                label: row.name || 'Partner shop',
                value: row.clicks,
                detail: `${formatCount(row.visitors)} visitors`,
              }))}
            />
          }
          rightTitle="Referring page placements"
          right={
            <RankedList
              total={Math.max(referrals.totals.clicks, 1)}
              rows={referrals.byPlacement.slice(0, 10).map((row) => ({
                label: formatPlacementName(row.name),
                value: row.clicks,
                detail: `${formatCount(row.visitors)} visitors`,
              }))}
            />
          }
        />
      )}

      <SplitPanel
        title="Acquisition"
        description="Where visitors arrive from and which sources convert."
        leftTitle="Traffic sources"
        left={
          <RankedList
            rows={data.sources.slice(0, 10).map((row) => ({
              label: row.name || 'Direct / unknown',
              value: row.sessions,
              detail: `${formatCount(row.visitors)} visitors · ${row.bounce_rate.toFixed(1)}% bounce`,
              icon: <ChannelIcon name={row.name} />,
            }))}
            total={data.current.sessions}
            activeLabel={filters.channel}
            onRowClick={(row) => toggleFilter('channel', sourceValue(row.label))}
          />
        }
        rightTitle="Conversions by source"
        right={
          <RankedList
            total={conversions.conversions}
            rows={data.conversions.bySource.slice(0, 10).map((row) => ({
              label: row.name || 'Direct / unknown',
              value: row.conversions,
              detail: includeRevenue ? formatMoneyCard(row.revenue) : undefined,
            }))}
          />
        }
      />

      <DashboardPanel title="Content" description="Pages that attract visits and shape navigation.">
        <div className="dashboard-triple">
          <section>
            <h3>Top pages</h3>
            <RankedList
              total={data.current.pageViews}
              rows={data.pages.slice(0, 10).map((row) => ({
                label: row.name,
                value: row.views,
                detail: `${formatCount(row.visitors)} visitors`,
              }))}
              activeLabel={filters.page}
              onRowClick={(row) => toggleFilter('page', row.label)}
            />
          </section>
          <section>
            <h3>Entry pages</h3>
            <RankedList
              total={data.current.sessions}
              rows={data.entryPages.slice(0, 10).map((row) => ({
                label: row.name,
                value: row.sessions,
                detail: `${row.bounce_rate.toFixed(1)}% bounce`,
              }))}
              activeLabel={filters.entry_page}
              onRowClick={(row) => toggleFilter('entry_page', row.label)}
            />
          </section>
          <section>
            <h3>Exit pages</h3>
            <RankedList
              total={data.current.sessions}
              rows={data.exitPages
                .slice(0, 10)
                .map((row) => ({ label: row.name, value: row.sessions }))}
              activeLabel={filters.exit_page}
              onRowClick={(row) => toggleFilter('exit_page', row.label)}
            />
          </section>
        </div>
      </DashboardPanel>

      <GeographyPanel
        countries={data.countries}
        cities={data.cities}
        total={data.current.sessions}
        live={liveByCountry}
        activeCountry={filters.country}
        activeCity={filters.city}
        onToggleCountry={(code) => toggleFilter('country', code)}
        onToggleCity={(city) => toggleFilter('city', city)}
      />

      <DashboardPanel title="Technology" description="Device, browser, and operating-system mix.">
        <div className="dashboard-triple">
          <section>
            <h3>Devices</h3>
            <RankedList
              total={data.current.sessions}
              rows={data.devices.map((row) => ({
                label: row.name || 'Unknown',
                value: row.count,
                icon: <TechIcon type="device" name={row.name} />,
              }))}
              activeLabel={filters.device}
              onRowClick={(row) => toggleFilter('device', row.label)}
            />
          </section>
          <section>
            <h3>Browsers</h3>
            <RankedList
              total={data.current.sessions}
              rows={data.browsers.slice(0, 10).map((row) => ({
                label: row.name || 'Unknown',
                value: row.count,
                icon: <TechIcon type="browser" name={row.name} />,
              }))}
              activeLabel={filters.browser}
              onRowClick={(row) => toggleFilter('browser', row.label)}
            />
          </section>
          <section>
            <h3>Operating systems</h3>
            <RankedList
              total={data.current.sessions}
              rows={data.os.slice(0, 10).map((row) => ({
                label: row.name || 'Unknown',
                value: row.count,
                icon: <TechIcon type="os" name={row.name} />,
              }))}
              activeLabel={filters.os}
              onRowClick={(row) => toggleFilter('os', row.label)}
            />
          </section>
        </div>
      </DashboardPanel>
    </div>
  );

  function toggleFilter(key: keyof AnalyticsFilters, value: string) {
    if (data.source === 'ga4' || source === 'ga4') return;
    setFilters((current) =>
      current[key] === value
        ? Object.fromEntries(Object.entries(current).filter(([entryKey]) => entryKey !== key))
        : { ...current, [key]: value },
    );
  }
}

function sourceValue(label: string): string {
  return label === 'Direct / unknown' ? 'Direct' : label;
}

function formatPlacementName(raw: string): string {
  if (!raw) return 'Direct';
  if (raw.startsWith('/')) return raw;
  const parts = raw.split('_').filter(Boolean);
  if (parts.length <= 1) return raw;
  const capitalize = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
  return `${capitalize(parts[0]!)} · ${parts.slice(1).join(' ')}`;
}

function filterLabel(key: keyof AnalyticsFilters): string {
  const labels: Record<keyof AnalyticsFilters, string> = {
    channel: 'Channel',
    country: 'Country',
    city: 'City',
    page: 'Page',
    entry_page: 'Entry',
    exit_page: 'Exit',
    browser: 'Browser',
    os: 'OS',
    device: 'Device',
  };
  return labels[key];
}
