import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Badge, type BadgeVariant } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Dialog } from '@cloudflare/kumo/components/dialog';
import { ArrowsClockwiseIcon as FiRefreshCw, XIcon as FiX } from '@phosphor-icons/react';

import type { AnalyticsRange } from '@/ui/analytics-range';
import { ChartEmpty } from '@/ui/chart-utils';
import { DashboardError, DashboardPanel, PeriodBadge } from '@/ui/dashboard';
import { formatCount, formatPercent } from '@/ui/format';
import { IntegrationStatus } from '@/ui/integration-status';
import { apiFetch } from '@/ui/query-request';
import {
  fetchYandexTrafficRefresh,
  siteYandexDoctorQueryOptions,
  siteYandexQuotaQueryOptions,
  siteYandexTrafficQueryOptions,
  type YandexSiteProblemItem,
  type YandexSiteProblemSeverity,
} from '@/ui/query-options';
import { OrganicSearchLoading, OrganicSearchSetupState } from './organic-search-states';
import { SearchInventoryTable, type SearchInventoryItem } from './search-inventory-table';
import {
  SearchActiveLegend,
  SearchCompareToggle,
  SearchKpiToggleStrip,
  SearchPerformanceChart,
  countActiveDays,
  getActiveSinceDate,
  toggleActiveMetrics,
  type SearchChartMetricKey,
  type SearchKpiItem,
} from './search-performance-chart';

const YANDEX_AVAILABLE_METRICS: ReadonlyArray<SearchChartMetricKey> = [
  'clicks',
  'impressions',
  'ctr',
  'position',
];

type YandexRecrawlResult = {
  accepted: true;
  submittedCount: number;
  failedUrls: string[];
  quota: { dailyQuota: number; quotaRemainder: number };
};

function problemSeverityBadge(severity: YandexSiteProblemSeverity): {
  variant: BadgeVariant;
  label: string;
} {
  switch (severity) {
    case 'FATAL':
      return { variant: 'error', label: 'Fatal' };
    case 'CRITICAL':
      return { variant: 'warning', label: 'Critical' };
    case 'POSSIBLE_PROBLEM':
      return { variant: 'info', label: 'Warning' };
    case 'RECOMMENDATION':
      return { variant: 'neutral', label: 'Recommendation' };
  }
}

function formatProblemType(type: string): string {
  return type
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function YandexWebmasterView({
  workspaceId,
  siteId,
  range,
  canManageWorkspace,
}: {
  workspaceId: string;
  siteId: number;
  range: AnalyticsRange;
  canManageWorkspace: boolean;
}) {
  const queryClient = useQueryClient();
  const [activeMetrics, setActiveMetrics] = useState<SearchChartMetricKey[]>([
    'clicks',
    'impressions',
  ]);
  const [compareEnabled, setCompareEnabled] = useState(false);
  const [recrawlOpen, setRecrawlOpen] = useState(false);
  const [urlDraft, setUrlDraft] = useState('');

  const doctor = useQuery({
    ...siteYandexDoctorQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId),
  });
  const bindingReady = Boolean(
    doctor.data?.enabled && doctor.data.binding.configured && doctor.data.grant.status === 'active',
  );
  const traffic = useQuery({
    ...siteYandexTrafficQueryOptions(workspaceId, siteId, range),
    enabled: Boolean(workspaceId && bindingReady),
  });
  const quota = useQuery({
    ...siteYandexQuotaQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && bindingReady && recrawlOpen),
  });

  const refreshLive = useMutation({
    mutationFn: () => fetchYandexTrafficRefresh(siteId, range),
    onSuccess: async (fresh) => {
      queryClient.setQueryData(
        siteYandexTrafficQueryOptions(workspaceId, siteId, range).queryKey,
        fresh,
      );
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: siteYandexDoctorQueryOptions(workspaceId, siteId).queryKey,
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'overview'],
        }),
      ]);
    },
  });

  const urls = uniqueUrlLines(urlDraft);
  const recrawl = useMutation({
    mutationFn: () =>
      apiFetch<YandexRecrawlResult>(`/api/sites/${siteId}/yandex/recrawl`, {
        method: 'POST',
        body: JSON.stringify({ urls }),
      }),
    onSuccess: () => {
      setUrlDraft('');
      void quota.refetch();
    },
  });

  const closeRecrawlDialog = () => {
    setRecrawlOpen(false);
    setUrlDraft('');
    recrawl.reset();
  };

  if (doctor.isPending) {
    return <OrganicSearchLoading provider="yandex" />;
  }
  if (doctor.isError) {
    return (
      <DashboardError
        title="Yandex Webmaster is unavailable"
        error={doctor.error}
        onRetry={() => void doctor.refetch()}
      />
    );
  }
  if (!doctor.data.enabled) {
    return (
      <OrganicSearchSetupState
        provider="yandex"
        siteId={siteId}
        title="Yandex Webmaster is disabled"
        body="This deployment has not enabled the managed Yandex Webmaster integration."
      />
    );
  }
  if (doctor.data.grant.status === 'reconnect_required') {
    return (
      <OrganicSearchSetupState
        provider="yandex"
        siteId={siteId}
        title="Reconnect Yandex Webmaster token"
        body="The Yandex OAuth token expired or was revoked. Paste a fresh OAuth token with webmaster:hostinfo and webmaster:verify scopes."
      />
    );
  }
  if (!doctor.data.binding.configured) {
    return (
      <OrganicSearchSetupState
        provider="yandex"
        siteId={siteId}
        title="Connect Yandex Webmaster"
        body="Connect a Yandex OAuth token (webmaster:hostinfo + webmaster:verify) at Workspace scope, then link this product to its verified Yandex host."
      />
    );
  }

  const dailyRows = traffic.data?.daily ?? [];
  const previousDaily = traffic.data?.previousDaily ?? [];
  const trafficUnavailable = traffic.data?.trafficAvailable === false;
  const diagnosticsUnavailable = traffic.data?.diagnosticsAvailable === false;
  const hasFetchedAt = Boolean(
    traffic.data?.fetchedAt &&
    Number.isFinite(Date.parse(traffic.data.fetchedAt)) &&
    Date.parse(traffic.data.fetchedAt) > 0,
  );
  const currentTotals = traffic.data?.currentTotals ?? {
    clicks: 0,
    impressions: 0,
    ctr: 0,
    position: 0,
  };
  const previousTotals = traffic.data?.previousTotals ?? {
    clicks: 0,
    impressions: 0,
    ctr: 0,
    position: 0,
  };
  const summary = traffic.data?.summary;
  const problems = traffic.data?.problems ?? [];
  const queries = traffic.data?.queries ?? [];
  const inventoryItems: SearchInventoryItem[] = queries.map((row) => ({
    id: row.query,
    label: row.query,
    title: row.query,
    clicks: row.clicks,
    impressions: row.impressions,
    ctr: row.ctr,
    position: row.position > 0 ? row.position : null,
  }));
  const canCompare = !trafficUnavailable && dailyRows.length > 0 && previousDaily.length > 0;
  const activeDays = countActiveDays(dailyRows);
  const activeSince = getActiveSinceDate(dailyRows);
  const kpiItems: SearchKpiItem[] = [
    {
      metric: 'clicks',
      label: 'Yandex clicks',
      value: trafficUnavailable ? 'n/a' : formatCount(currentTotals.clicks),
      detail: trafficUnavailable
        ? 'Traffic history temporarily unavailable'
        : periodDelta(currentTotals.clicks, previousTotals.clicks),
      tone: trafficUnavailable
        ? 'neutral'
        : currentTotals.clicks >= previousTotals.clicks
          ? 'positive'
          : 'neutral',
    },
    {
      metric: 'impressions',
      label: 'Yandex impressions',
      value: trafficUnavailable ? 'n/a' : formatCount(currentTotals.impressions),
      detail: trafficUnavailable
        ? 'Traffic history temporarily unavailable'
        : periodDelta(currentTotals.impressions, previousTotals.impressions),
      tone: trafficUnavailable
        ? 'neutral'
        : currentTotals.impressions >= previousTotals.impressions
          ? 'positive'
          : 'neutral',
    },
    {
      metric: 'ctr',
      label: 'Average CTR',
      value: trafficUnavailable ? 'n/a' : formatPercent(currentTotals.ctr),
      detail: trafficUnavailable
        ? 'Traffic history temporarily unavailable'
        : ctrDelta(currentTotals.ctr, previousTotals.ctr),
    },
    {
      metric: 'position',
      label: 'Average position',
      value: trafficUnavailable
        ? 'n/a'
        : currentTotals.position > 0
          ? currentTotals.position.toFixed(1)
          : 'n/a',
      detail: trafficUnavailable
        ? 'Traffic history temporarily unavailable'
        : positionDelta(currentTotals.position, previousTotals.position),
      tone:
        !trafficUnavailable &&
        currentTotals.position > 0 &&
        previousTotals.position > 0 &&
        currentTotals.position <= previousTotals.position
          ? 'positive'
          : 'neutral',
    },
  ];

  const refreshing = traffic.isFetching || refreshLive.isPending;
  const connectionReady = doctor.data.aggregate === 'ready' || Boolean(traffic.data);
  const quotaData = quota.data ?? traffic.data?.quota ?? null;
  const quotaLabel = quota.isPending
    ? 'Checking quota…'
    : quotaData
      ? `Remaining ${formatCount(quotaData.quotaRemainder)} / ${formatCount(quotaData.dailyQuota)} today`
      : 'Quota unavailable';

  return (
    <div className="site-dashboard bing-workbench organic-search-provider-view">
      <div className="gsc-status-line bing-status-line">
        <IntegrationStatus
          variant={
            trafficUnavailable || traffic.data?.stale
              ? 'warning'
              : connectionReady
                ? 'success'
                : 'warning'
          }
          label={
            trafficUnavailable
              ? 'Traffic unavailable'
              : traffic.data?.stale
                ? 'Rate limited (cached)'
                : connectionReady
                  ? 'Connected'
                  : 'Sync delayed'
          }
        />
        <span>Verified Yandex host</span>
        <span className="gsc-status-spacer" />
        <span>
          {traffic.isPlaceholderData
            ? 'Updating selected period'
            : hasFetchedAt && traffic.data?.fetchedAt
              ? `Synced ${formatTimestamp(traffic.data.fetchedAt)}`
              : 'Not synced yet'}
        </span>
        <div className="bing-status-actions">
          <Button
            variant="secondary"
            size="sm"
            icon={FiRefreshCw}
            type="button"
            loading={refreshing}
            disabled={refreshing}
            onClick={() => refreshLive.mutate()}
          >
            Refresh
          </Button>
          {canManageWorkspace && (
            <Button
              variant="secondary"
              size="sm"
              type="button"
              onClick={() => setRecrawlOpen(true)}
            >
              Recrawl URLs
            </Button>
          )}
        </div>
      </div>

      {(!connectionReady && doctor.data.health.status === 'fail') || refreshLive.isError ? (
        <div className="gsc-diagnostic" role="status">
          <strong>Yandex Webmaster could not refresh</strong>
          <span>
            {refreshLive.error?.message ||
              doctor.data.health.error ||
              'Check your Yandex OAuth token in Integrations.'}
          </span>
        </div>
      ) : null}

      {traffic.isPending ? (
        <OrganicSearchLoading provider="yandex" showStatus={false} />
      ) : traffic.isError ? (
        <DashboardError
          title="Yandex search data is unavailable"
          error={traffic.error}
          onRetry={() => void traffic.refetch()}
        />
      ) : traffic.data ? (
        <>
          <SearchKpiToggleStrip
            items={kpiItems}
            activeMetrics={activeMetrics}
            engine="yandex"
            ariaLabel="Yandex search metrics"
            onToggleMetric={(metric) =>
              setActiveMetrics((current) =>
                toggleActiveMetrics(current, metric, YANDEX_AVAILABLE_METRICS),
              )
            }
          />

          <YandexSiteHealthPanel
            summary={summary}
            problems={problems}
            diagnosticsUnavailable={diagnosticsUnavailable}
          />

          <DashboardPanel
            title="Yandex search performance"
            description="Daily clicks, impressions, CTR, and position from Yandex."
            action={
              !trafficUnavailable && dailyRows.length > 0 ? (
                <div className="dashboard-panel-actions">
                  <SearchActiveLegend
                    activeMetrics={activeMetrics}
                    engine="yandex"
                    comparing={canCompare && compareEnabled}
                  />
                  {canCompare && (
                    <SearchCompareToggle checked={compareEnabled} onChange={setCompareEnabled} />
                  )}
                </div>
              ) : undefined
            }
          >
            {trafficUnavailable ? (
              <ChartEmpty>
                Yandex search history is temporarily unavailable. Click Refresh to retry.
              </ChartEmpty>
            ) : (
              <SearchPerformanceChart
                rows={dailyRows}
                previousRows={previousDaily}
                currentStartDate={traffic.data.fromDt}
                previousStartDate={traffic.data.previousFromDt}
                activeMetrics={activeMetrics}
                availableMetrics={YANDEX_AVAILABLE_METRICS}
                engine="yandex"
                compareEnabled={compareEnabled}
                onCompareChange={setCompareEnabled}
                ariaLabel="Daily Yandex search performance"
                railAriaLabel="Yandex performance summary"
                extraInsight={
                  activeSince
                    ? {
                        label: 'Active since',
                        value: formatProviderDate(activeSince),
                        detail: `${formatCount(activeDays)} active ${activeDays === 1 ? 'day' : 'days'} · through ${formatProviderDate(traffic.data.toDt)}`,
                      }
                    : {
                        label: 'Window',
                        value: formatProviderDate(traffic.data.fromDt),
                        detail: `Through ${formatProviderDate(traffic.data.toDt)}`,
                      }
                }
                emptyMessage="No Yandex search traffic was reported in this period."
              />
            )}
          </DashboardPanel>

          <DashboardPanel
            title="Top Yandex queries"
            description="Popular search queries reported by Yandex Webmaster (Top 100 by clicks)."
            action={
              <PeriodBadge>
                {formatCount(queries.length)} {queries.length === 1 ? 'query' : 'queries'}
              </PeriodBadge>
            }
          >
            <SearchInventoryTable
              rows={inventoryItems}
              itemLabel="Query"
              emptyMessage="No Yandex queries were reported in this period."
              searchPlaceholder="Filter queries"
              showPosition
              defaultPageSize={10}
            />
          </DashboardPanel>
        </>
      ) : null}

      <Dialog.Root
        open={recrawlOpen}
        onOpenChange={(open) => {
          if (open) setRecrawlOpen(true);
          else closeRecrawlDialog();
        }}
      >
        <Dialog className="arcops-settings-dialog bing-submission-dialog" size="base">
          <header className="arcops-settings-dialog-header">
            <Dialog.Title>Request Yandex recrawl</Dialog.Title>
            <Button
              variant="ghost"
              shape="square"
              size="sm"
              icon={FiX}
              type="button"
              aria-label="Close dialog"
              onClick={closeRecrawlDialog}
            />
          </header>
          <div className="arcops-settings-dialog-body">
            <p className="bing-submission-description">
              Enqueue specific HTTPS URLs on this site for priority Yandex re-indexing. Note: Arcops
              IndexNow pushes also notify Yandex automatically for bulk updates.
            </p>
            <form
              className="bing-submission-form"
              onSubmit={(event) => {
                event.preventDefault();
                if (urls.length > 0 && urls.length <= 20) recrawl.mutate();
              }}
            >
              <label htmlFor="yandex-recrawl-urls">
                <span>URLs</span>
                <textarea
                  className="input bing-submission-textarea"
                  id="yandex-recrawl-urls"
                  value={urlDraft}
                  onChange={(event) => {
                    setUrlDraft(event.target.value);
                    recrawl.reset();
                  }}
                  placeholder="https://example.com/updated-page"
                  spellCheck={false}
                  disabled={recrawl.isPending}
                />
              </label>
              <div className="bing-submission-meta">
                <span>
                  {formatCount(urls.length)} unique {urls.length === 1 ? 'URL' : 'URLs'} · one per
                  line · maximum 20
                </span>
                <PeriodBadge>{quotaLabel}</PeriodBadge>
              </div>
              {quota.isError && (
                <DashboardError
                  title="Yandex recrawl quota is unavailable"
                  error={quota.error}
                  onRetry={() => void quota.refetch()}
                />
              )}
              {recrawl.isSuccess && (
                <div className="bing-submission-result is-success" role="status">
                  Yandex accepted {formatCount(recrawl.data.submittedCount)}{' '}
                  {recrawl.data.submittedCount === 1 ? 'URL' : 'URLs'}
                  {recrawl.data.failedUrls.length > 0
                    ? ` (${formatCount(recrawl.data.failedUrls.length)} failed).`
                    : '.'}
                </div>
              )}
              {recrawl.isError && (
                <div className="bing-submission-result is-error" role="alert">
                  {recrawl.error.message}
                </div>
              )}
              <div className="bing-submission-dialog-actions">
                <Button
                  variant="secondary"
                  type="button"
                  disabled={recrawl.isPending}
                  onClick={closeRecrawlDialog}
                >
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  type="submit"
                  loading={recrawl.isPending}
                  disabled={recrawl.isPending || urls.length === 0 || urls.length > 20}
                >
                  Submit to Yandex
                </Button>
              </div>
            </form>
          </div>
        </Dialog>
      </Dialog.Root>
    </div>
  );
}

function YandexSiteHealthPanel({
  summary,
  problems,
  diagnosticsUnavailable,
}: {
  summary:
    | {
        sqi: number | null;
        searchablePagesCount: number | null;
        excludedPagesCount: number | null;
      }
    | undefined;
  problems: YandexSiteProblemItem[];
  diagnosticsUnavailable?: boolean;
}) {
  const hasCritical = problems.some((p) => p.severity === 'FATAL' || p.severity === 'CRITICAL');
  const diagnosticsOffline = Boolean(diagnosticsUnavailable && problems.length === 0);
  return (
    <DashboardPanel
      title="Index & site diagnostics"
      description="SQI (Site Quality Index), searchable page counts, and active Yandex Webmaster diagnostics."
    >
      <dl className="bing-crawl-summary">
        <div>
          <dt>Site Quality Index (SQI)</dt>
          <dd>{summary?.sqi != null ? formatCount(summary.sqi) : 'n/a'}</dd>
          <span>Yandex ИКС quality score</span>
        </div>
        <div>
          <dt>Searchable pages</dt>
          <dd>
            {summary?.searchablePagesCount != null
              ? formatCount(summary.searchablePagesCount)
              : 'n/a'}
          </dd>
          <span>In Yandex search index</span>
        </div>
        <div data-tone={(summary?.excludedPagesCount ?? 0) > 0 ? 'warning' : 'neutral'}>
          <dt>Excluded pages</dt>
          <dd>
            {summary?.excludedPagesCount != null ? formatCount(summary.excludedPagesCount) : 'n/a'}
          </dd>
          <span>Filtered, 4xx/5xx, or non-canonical</span>
        </div>
      </dl>

      <section className="bing-current-issues" aria-labelledby="yandex-current-issues-title">
        <div className="search-health-status bing-current-issues-status">
          <IntegrationStatus
            variant={hasCritical || diagnosticsOffline ? 'warning' : 'success'}
            label={
              hasCritical
                ? 'Needs attention'
                : diagnosticsOffline
                  ? 'Diagnostics unavailable'
                  : problems.length > 0
                    ? 'Advisories'
                    : 'Healthy'
            }
          />
          <div>
            <strong id="yandex-current-issues-title">
              {problems.length > 0
                ? `${formatCount(problems.length)} active ${problems.length === 1 ? 'diagnostic' : 'diagnostics'}`
                : diagnosticsOffline
                  ? 'Diagnostics could not be loaded'
                  : 'No active site diagnostics'}
            </strong>
            <span>
              {hasCritical
                ? 'Fatal/Critical problems are mirrored into your Overview Action Queue.'
                : diagnosticsOffline
                  ? 'Yandex diagnostics endpoint was unavailable during the last check.'
                  : 'Checked against Yandex Webmaster site diagnostics.'}
            </span>
          </div>
        </div>

        {problems.length > 0 && (
          <ul className="bing-issue-categories">
            {problems.map((problem) => {
              const badge = problemSeverityBadge(problem.severity);
              return (
                <li key={problem.type}>
                  <div>
                    <strong>{formatProblemType(problem.type)}</strong>
                    <span>
                      {problem.type}
                      {problem.lastStateUpdate
                        ? ` · updated ${formatTimestamp(problem.lastStateUpdate)}`
                        : ''}
                    </span>
                  </div>
                  <Badge variant={badge.variant}>{badge.label}</Badge>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </DashboardPanel>
  );
}

function periodDelta(current: number, previous: number): string {
  if (!previous) return current ? 'New in this period' : 'No change';
  const value = ((current - previous) / previous) * 100;
  if (Math.abs(value) < 0.05) return 'Flat vs prev period';
  return `${value > 0 ? '+' : ''}${value.toFixed(1)}% vs prev period`;
}

function ctrDelta(current: number, previous: number): string {
  const points = (current - previous) * 100;
  if (Math.abs(points) < 0.005) return 'Flat vs prev period';
  return `${points > 0 ? '+' : ''}${points.toFixed(2)} pp vs prev period`;
}

function positionDelta(current: number, previous: number): string {
  if (current <= 0) return 'No position reported';
  if (previous <= 0) return 'New in this period';
  const improved = previous - current;
  if (Math.abs(improved) < 0.05) return 'Flat vs prev period';
  return `${improved > 0 ? '+' : ''}${improved.toFixed(1)} pos ${improved > 0 ? 'better' : 'lower'} vs prev period`;
}

function uniqueUrlLines(value: string): string[] {
  return [
    ...new Set(
      value
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ];
}

function formatProviderDate(value: string): string {
  const date = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function formatTimestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}
