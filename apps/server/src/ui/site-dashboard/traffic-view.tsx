import { Button } from '@cloudflare/kumo/components/button';
import { useState } from 'react';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import {
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
  type SortingState,
} from '@tanstack/react-table';
import {
  ArrowsDownUpIcon as FiChevronsUp,
  CaretDownIcon as FiChevronDown,
  CaretUpIcon as FiChevronUp,
} from '@phosphor-icons/react';

import { formatBucketLabel, formatCompactNumber } from '@/ui/chart-utils';
import {
  ArcopsEChart,
  trendDataZoom,
  type ArcopsEChartOption,
  trendAxisPointer,
} from '@/ui/echart';
import type { AnalyticsRange } from '@/ui/analytics-range';
import {
  DashboardError,
  DashboardLoading,
  DashboardMetric,
  DashboardPanel,
  DashboardStateNotice,
  PeriodBadge,
} from '@/ui/dashboard';
import { formatCount, formatPercent, formatRelative } from '@/ui/format';
import {
  sitesQueryOptions,
  siteTrafficQueryOptions,
  siteTrafficTrendQueryOptions,
  type TrafficPayload,
} from '@/ui/query-options';

type TrafficBucket = TrafficPayload['buckets'][number];

export function TrafficDashboard({
  workspaceId,
  siteId,
  range,
  onOpenConnections,
}: {
  workspaceId: string;
  siteId: number;
  range: AnalyticsRange;
  onOpenConnections: (provider?: string) => void;
}) {
  const sources = useQuery({
    ...siteTrafficQueryOptions(workspaceId, siteId, range),
    enabled: Boolean(workspaceId),
  });
  const trend = useQuery({
    ...siteTrafficTrendQueryOptions(workspaceId, siteId, range),
    enabled: Boolean(workspaceId),
  });
  return (
    <TrafficView
      sources={sources}
      trend={trend}
      workspaceId={workspaceId}
      siteId={siteId}
      onOpenConnections={onOpenConnections}
    />
  );
}

function TrafficView({
  sources,
  trend,
  workspaceId,
  siteId,
  onOpenConnections,
}: {
  sources: UseQueryResult<TrafficPayload, Error>;
  trend: UseQueryResult<TrafficPayload, Error>;
  workspaceId: string;
  siteId: number;
  onOpenConnections: (provider?: string) => void;
}) {
  const [sorting, setSorting] = useState<SortingState>([{ id: 'sessions', desc: true }]);
  // Same single source as Monitor: `last_event_at` is the server's own
  // statement about whether Arcops Tracker has ever reported for this Product,
  // so an empty range can say which of the two it is.
  const siteInventory = useQuery({
    ...sitesQueryOptions(workspaceId, false),
    enabled: Boolean(workspaceId),
  });
  const trackerLastEventAt =
    siteInventory.data?.sites.find((candidate) => candidate.id === siteId)?.last_event_at ?? null;
  const sourceBuckets = sources.data?.buckets ?? [];
  const trendBuckets = trend.data?.buckets ?? [];
  const trendGranularity = trend.data?.granularity;
  const totals = trendBuckets.reduce(
    (acc, bucket) => ({
      visitors: acc.visitors + (bucket.visitors ?? 0),
      sessions: acc.sessions + bucket.sessions,
      pageviews: acc.pageviews + bucket.pageviews,
    }),
    { visitors: 0, sessions: 0, pageviews: 0 },
  );
  const sourceSessions = sourceBuckets.reduce((sum, bucket) => sum + bucket.sessions, 0);
  const trafficZoom = trendDataZoom(trendBuckets.length);
  const trafficChartOption: ArcopsEChartOption = {
    grid: { top: 36, right: 16, bottom: trafficZoom ? 46 : 28, left: 48 },
    ...(trafficZoom ? { dataZoom: trafficZoom } : {}),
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
      valueFormatter: (value: unknown) => formatCompactNumber(Number(value)),
    },
    xAxis: {
      type: 'category',
      data: trendBuckets.map((bucket) => bucket.bucket),
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        color: 'var(--text-2)',
        hideOverlap: true,
        formatter: (value: string) => formatBucketLabel(value, trendGranularity),
      },
    },
    yAxis: {
      type: 'value',
      min: 0,
      splitLine: { lineStyle: { color: 'var(--border-soft)' } },
      axisLabel: {
        color: 'var(--text-2)',
        formatter: (value: number) => formatCompactNumber(value),
      },
    },
    series: [
      {
        type: 'bar',
        name: 'Pageviews',
        data: trendBuckets.map((bucket) => bucket.pageviews),
        itemStyle: { color: 'var(--chart-series-secondary)', borderRadius: [3, 3, 0, 0] },
        barCategoryGap: '28%',
      },
      {
        type: 'bar',
        name: 'Visitors',
        data: trendBuckets.map((bucket) => bucket.visitors),
        itemStyle: { color: 'var(--chart-series-primary)', borderRadius: [3, 3, 0, 0] },
      },
    ],
  };
  const columns: Array<ColumnDef<TrafficBucket>> = [
    {
      accessorKey: 'bucket',
      header: 'Source',
      cell: ({ getValue }) => (
        <span className="traffic-source-name">{String(getValue() || 'Direct / unknown')}</span>
      ),
    },
    {
      accessorKey: 'sessions',
      header: 'Sessions',
      cell: ({ getValue }) => formatCount(Number(getValue())),
    },
    {
      accessorKey: 'pageviews',
      header: 'Pageviews',
      cell: ({ getValue }) => formatCount(Number(getValue())),
    },
    {
      id: 'pagesPerSession',
      accessorFn: (row) => (row.sessions ? row.pageviews / row.sessions : 0),
      header: 'Pages / session',
      cell: ({ getValue }) => Number(getValue()).toFixed(1),
    },
    {
      id: 'share',
      accessorFn: (row) => (sourceSessions ? row.sessions / sourceSessions : 0),
      header: 'Share',
      cell: ({ getValue }) => {
        const share = Number(getValue());
        return (
          <div className="traffic-share">
            <span>{formatPercent(share)}</span>
            <span className="traffic-share-track" aria-hidden="true">
              <span className="traffic-share-fill" style={{ width: `${share * 100}%` }} />
            </span>
          </div>
        );
      },
    },
  ];
  const table = useReactTable({
    data: sourceBuckets,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });

  if (sources.isPending || trend.isPending) {
    return <TrafficLoading />;
  }
  if (sources.isError) {
    return <SectionError error={sources.error} onRetry={() => void sources.refetch()} />;
  }
  if (trend.isError) {
    return <SectionError error={trend.error} onRetry={() => void trend.refetch()} />;
  }
  // A range with no visitors, sessions or pageviews is not a measurement of
  // zero: it means nothing arrived to measure. Report the channel instead.
  if (totals.visitors === 0 && totals.sessions === 0 && totals.pageviews === 0) {
    return (
      <div className="traffic-dashboard">
        <DashboardStateNotice
          title={
            trackerLastEventAt ? 'No traffic in this range.' : 'No traffic is being recorded yet.'
          }
          body={
            trackerLastEventAt
              ? 'Arcops Tracker is reporting, but no visits landed in the selected range. Widen the range before reading anything into this.'
              : 'Arcops Tracker has not reported for this Product, so there are no visits to measure.'
          }
          detail={
            trackerLastEventAt
              ? `Last tracker event ${formatRelative(trackerLastEventAt)}`
              : undefined
          }
          action={
            trackerLastEventAt ? undefined : (
              <Button
                variant="secondary"
                size="sm"
                type="button"
                onClick={() => onOpenConnections('arcops-tracker')}
              >
                Install or verify Arcops Tracker
              </Button>
            )
          }
        />
      </div>
    );
  }

  return (
    <div className="traffic-dashboard">
      <div className="dashboard-metrics">
        <DashboardMetric
          label="Daily visitors"
          definitionId="dailyVisitors"
          value={formatCount(totals.visitors)}
          detail="Sum of daily unique visitors"
        />
        <DashboardMetric
          label="Sessions"
          definitionId="sessions"
          value={formatCount(totals.sessions)}
          detail="Visits across all tracked sources"
        />
        <DashboardMetric
          label="Pageviews"
          definitionId="pageviews"
          value={formatCount(totals.pageviews)}
          detail="Total pages viewed"
        />
        <DashboardMetric
          label="Pages / session"
          definitionId="pagesPerSession"
          value={totals.sessions ? (totals.pageviews / totals.sessions).toFixed(1) : '0.0'}
          detail="Average depth per visit"
        />
      </div>

      <DashboardPanel
        title="Traffic trend"
        description="Daily page consumption and unique audience across the selected site."
      >
        {trendBuckets.length === 0 ? (
          <div className="state">No traffic in this period.</div>
        ) : (
          <ArcopsEChart option={trafficChartOption} ariaLabel="Daily visitors and pageviews" />
        )}
      </DashboardPanel>

      <DashboardPanel
        title="Traffic sources"
        description="Sessions and engagement grouped by acquisition source."
        action={<PeriodBadge>{formatCount(sourceBuckets.length)} sources</PeriodBadge>}
      >
        {sourceBuckets.length === 0 ? (
          <div className="state">No traffic sources in this period.</div>
        ) : (
          <div className="arcops-data-table">
            <table>
              <thead>
                {table.getHeaderGroups().map((headerGroup) => (
                  <tr key={headerGroup.id}>
                    {headerGroup.headers.map((header) => {
                      const numeric = header.column.id !== 'bucket';
                      const sorted = header.column.getIsSorted();
                      return (
                        <th
                          key={header.id}
                          className={numeric ? 'num' : undefined}
                          aria-sort={
                            sorted === 'asc'
                              ? 'ascending'
                              : sorted === 'desc'
                                ? 'descending'
                                : 'none'
                          }
                        >
                          {header.isPlaceholder ? null : (
                            <button
                              type="button"
                              className="data-table-sort"
                              onClick={header.column.getToggleSortingHandler()}
                            >
                              {flexRender(header.column.columnDef.header, header.getContext())}
                              <span className="data-table-sort-mark" aria-hidden="true">
                                {sorted === 'asc' ? (
                                  <FiChevronUp />
                                ) : sorted === 'desc' ? (
                                  <FiChevronDown />
                                ) : (
                                  <FiChevronsUp />
                                )}
                              </span>
                            </button>
                          )}
                        </th>
                      );
                    })}
                  </tr>
                ))}
              </thead>
              <tbody>
                {table.getRowModel().rows.map((row) => (
                  <tr key={row.id}>
                    {row.getVisibleCells().map((cell) => {
                      const numeric = cell.column.id !== 'bucket';
                      return (
                        <td key={cell.id} className={numeric ? 'num' : undefined}>
                          {flexRender(cell.column.columnDef.cell, cell.getContext())}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </DashboardPanel>
    </div>
  );
}

function TrafficLoading() {
  return (
    <DashboardLoading
      title="Traffic"
      description="Understand audience volume, visit depth, and the sources driving acquisition."
      metrics={4}
      panels={2}
      showHeader={false}
    />
  );
}

function SectionError({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <DashboardError
      title="This section is unavailable"
      error={error instanceof Error ? error : 'Request failed'}
      onRetry={onRetry}
    />
  );
}
