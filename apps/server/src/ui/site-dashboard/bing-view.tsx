import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Button } from '@cloudflare/kumo/components/button';
import { Dialog } from '@cloudflare/kumo/components/dialog';
import { ArrowsClockwiseIcon as FiRefreshCw, XIcon as FiX } from '@phosphor-icons/react';

import type { AnalyticsRange } from '@/ui/analytics-range';
import { ChartViewSwitch } from '@/ui/chart-utils';
import { DashboardError, DashboardPanel, PeriodBadge } from '@/ui/dashboard';
import { formatCount, formatPercent } from '@/ui/format';
import { IntegrationStatus } from '@/ui/integration-status';
import { apiFetch } from '@/ui/query-request';
import {
  siteBingDoctorQueryOptions,
  siteBingQuotaQueryOptions,
  siteBingTrafficQueryOptions,
  type BingCrawlIssueCode,
  type BingCrawlIssueRow,
  type BingTrafficPayload,
  type BingTrafficRow,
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

const BING_AVAILABLE_METRICS: ReadonlyArray<SearchChartMetricKey> = [
  'clicks',
  'impressions',
  'ctr',
];

const INVENTORY_VIEWS = [
  { value: 'queries', label: 'Top queries' },
  { value: 'pages', label: 'Top pages' },
] as const;

type BingInventoryView = (typeof INVENTORY_VIEWS)[number]['value'];

const BING_ISSUE_META: Record<BingCrawlIssueCode, { label: string; guidance: string }> = {
  contains_malware: {
    label: 'Malware detected',
    guidance: 'Remove malicious content and request a review.',
  },
  server_error: { label: 'Server errors', guidance: 'Restore reliable 5xx responses.' },
  dns_error: { label: 'DNS errors', guidance: 'Check authoritative DNS and host availability.' },
  timeout: { label: 'Timeouts', guidance: 'Reduce response time and connection failures.' },
  important_url_blocked: {
    label: 'Important URLs blocked',
    guidance: 'Review robots.txt rules for priority pages.',
  },
  client_error: {
    label: 'Client errors',
    guidance: 'Fix broken 4xx URLs or their internal links.',
  },
  blocked_by_robots: {
    label: 'Blocked by robots.txt',
    guidance: 'Confirm that blocked pages are intentional.',
  },
  redirect_301: {
    label: 'Permanent redirects',
    guidance: 'Update internal links to their final URLs.',
  },
  redirect_302: {
    label: 'Temporary redirects',
    guidance: 'Confirm that temporary redirects are still required.',
  },
  unknown: {
    label: 'Other crawl issues',
    guidance: 'Review the affected URL in Bing Webmaster Tools.',
  },
};

type BingSubmissionResult = {
  accepted: true;
  urlCount: number;
  quota: { dailyQuota: number | null; monthlyQuota: number | null };
};

export function BingWebmasterView({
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
  const [activeMetrics, setActiveMetrics] = useState<SearchChartMetricKey[]>([
    'clicks',
    'impressions',
  ]);
  const [compareEnabled, setCompareEnabled] = useState(false);
  const [inventoryView, setInventoryView] = useState<BingInventoryView>('queries');
  const [submitOpen, setSubmitOpen] = useState(false);
  const [issuesOpen, setIssuesOpen] = useState(false);
  const [urlDraft, setUrlDraft] = useState('');
  const doctor = useQuery({
    ...siteBingDoctorQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId),
  });
  const bindingReady = Boolean(
    doctor.data?.enabled &&
    doctor.data.binding.configured &&
    doctor.data.grant.auth_mode === 'api_token',
  );
  const traffic = useQuery({
    ...siteBingTrafficQueryOptions(workspaceId, siteId, range),
    enabled: Boolean(workspaceId && bindingReady),
  });
  const quota = useQuery({
    ...siteBingQuotaQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && bindingReady && submitOpen),
  });
  const urls = uniqueUrlLines(urlDraft);
  const submission = useMutation({
    mutationFn: () =>
      apiFetch<BingSubmissionResult>(`/api/sites/${siteId}/bing/submit`, {
        method: 'POST',
        body: JSON.stringify({ urls }),
      }),
    onSuccess: () => {
      setUrlDraft('');
      void quota.refetch();
    },
  });
  const closeSubmissionDialog = () => {
    setSubmitOpen(false);
    setUrlDraft('');
    submission.reset();
  };

  if (doctor.isPending) {
    return <OrganicSearchLoading provider="bing" />;
  }
  if (doctor.isError) {
    return (
      <DashboardError
        title="Bing Webmaster Tools is unavailable"
        error={doctor.error}
        onRetry={() => void doctor.refetch()}
      />
    );
  }
  if (!doctor.data.enabled) {
    return (
      <OrganicSearchSetupState
        provider="bing"
        siteId={siteId}
        title="Bing Webmaster Tools is disabled"
        body="This deployment has not enabled the managed Bing integration."
      />
    );
  }
  if (!doctor.data.binding.configured) {
    return (
      <OrganicSearchSetupState
        provider="bing"
        siteId={siteId}
        title="Connect a Bing site"
        body="Connect a Bing API key at Workspace scope, then link this product to the verified site that represents its production domain."
      />
    );
  }
  if (doctor.data.grant.auth_mode !== 'api_token') {
    return (
      <OrganicSearchSetupState
        provider="bing"
        siteId={siteId}
        title="Reconnect Bing with an API key"
        body="This product uses an older Bing authorization. Connect an API key, then link the verified site again."
      />
    );
  }

  const performanceRows = traffic.data?.performance.rows ?? [];
  const previousRows = traffic.data?.performance.previousRows ?? [];
  const performanceUnavailable = traffic.data?.performance.status === 'unavailable';
  const latestCrawl = traffic.data?.crawl.latest ?? null;
  const totalClicks = sumMetric(performanceRows, 'clicks');
  const previousClicks = sumMetric(previousRows, 'clicks');
  const totalImpressions = sumMetric(performanceRows, 'impressions');
  const previousImpressions = sumMetric(previousRows, 'impressions');
  const ctr = totalImpressions > 0 ? totalClicks / totalImpressions : 0;
  const previousCtr = previousImpressions > 0 ? previousClicks / previousImpressions : 0;
  const canCompare =
    !performanceUnavailable && performanceRows.length > 0 && previousRows.length > 0;
  const activeDays = countActiveDays(performanceRows);
  const activeSince = getActiveSinceDate(performanceRows);
  const perfDataThrough = traffic.data?.performance.dataThrough ?? null;
  const kpiItems: SearchKpiItem[] = [
    {
      metric: 'clicks',
      label: 'Bing clicks',
      value: formatCount(totalClicks),
      detail: periodDelta(totalClicks, previousClicks),
      tone: totalClicks >= previousClicks ? 'positive' : 'neutral',
    },
    {
      metric: 'impressions',
      label: 'Bing impressions',
      value: formatCount(totalImpressions),
      detail: periodDelta(totalImpressions, previousImpressions),
      tone: totalImpressions >= previousImpressions ? 'positive' : 'neutral',
    },
    {
      metric: 'ctr',
      label: 'Average CTR',
      value: formatPercent(ctr),
      detail: ctrDelta(ctr, previousCtr),
    },
    {
      label: 'Indexed pages',
      value: latestCrawl ? formatCount(latestCrawl.indexedPages) : 'n/a',
      detail: latestCrawl
        ? `Reported ${formatProviderDate(latestCrawl.date)}`
        : 'No crawl snapshot',
    },
  ];
  const refreshing = traffic.isFetching;
  const connectionReady = doctor.data.aggregate === 'ready' || Boolean(traffic.data);
  const dataThrough = perfDataThrough ?? traffic.data?.crawl.dataThrough ?? null;
  const inventory = inventoryView === 'queries' ? traffic.data?.queries : traffic.data?.pages;
  const inventoryItems: SearchInventoryItem[] = (inventory?.rows ?? []).map((row) => ({
    id: row.dimension,
    label: inventoryView === 'pages' ? compactUrl(row.dimension) : row.dimension,
    title: row.dimension,
    clicks: row.clicks,
    impressions: row.impressions,
    ctr: row.ctr,
    position: row.position,
  }));
  const quotaLabel = quota.isPending
    ? 'Checking quota'
    : `Daily ${formatQuota(quota.data?.dailyQuota)} · Monthly ${formatQuota(quota.data?.monthlyQuota)}`;

  return (
    <div className="site-dashboard bing-workbench organic-search-provider-view">
      <div className="gsc-status-line bing-status-line">
        <IntegrationStatus
          variant={connectionReady ? 'success' : 'warning'}
          label={connectionReady ? 'Connected' : 'Sync delayed'}
        />
        <span>Verified Bing site</span>
        <span className="gsc-status-spacer" />
        <span>
          {traffic.isPlaceholderData
            ? 'Updating selected period'
            : dataThrough
              ? `Data through ${formatProviderDate(dataThrough)}`
              : 'Waiting for Bing data'}
        </span>
        <div className="bing-status-actions">
          <Button
            variant="secondary"
            size="sm"
            icon={FiRefreshCw}
            type="button"
            loading={refreshing}
            disabled={refreshing}
            onClick={() => void traffic.refetch()}
          >
            Refresh
          </Button>
          {canManageWorkspace && (
            <Button variant="secondary" size="sm" type="button" onClick={() => setSubmitOpen(true)}>
              Submit URLs
            </Button>
          )}
        </div>
      </div>

      {!connectionReady && doctor.data.health.status === 'fail' && (
        <div className="gsc-diagnostic" role="status">
          <strong>Bing could not refresh</strong>
          <span>{doctor.data.health.error || 'Reconnect the API key from Integrations.'}</span>
        </div>
      )}

      {traffic.isPending ? (
        <OrganicSearchLoading provider="bing" showStatus={false} />
      ) : traffic.isError ? (
        <DashboardError
          title="Bing search data is unavailable"
          error={traffic.error}
          onRetry={() => void traffic.refetch()}
        />
      ) : traffic.data ? (
        <>
          <SearchKpiToggleStrip
            items={kpiItems}
            activeMetrics={activeMetrics}
            engine="bing"
            ariaLabel="Bing search metrics"
            onToggleMetric={(metric) =>
              setActiveMetrics((current) =>
                toggleActiveMetrics(current, metric, BING_AVAILABLE_METRICS),
              )
            }
          />

          <BingSearchHealthPanel
            crawl={traffic.data.crawl}
            issues={traffic.data.issues}
            onRetry={() => void traffic.refetch()}
            onOpenIssues={() => setIssuesOpen(true)}
          />

          <DashboardPanel
            title="Bing search performance"
            description="Daily clicks, impressions, and CTR from Bing."
            action={
              !performanceUnavailable && performanceRows.length > 0 ? (
                <div className="dashboard-panel-actions">
                  <SearchActiveLegend
                    activeMetrics={activeMetrics}
                    engine="bing"
                    comparing={canCompare && compareEnabled}
                  />
                  {canCompare && (
                    <SearchCompareToggle checked={compareEnabled} onChange={setCompareEnabled} />
                  )}
                </div>
              ) : undefined
            }
          >
            {performanceUnavailable ? (
              <DashboardError
                title="Bing performance data is unavailable"
                onRetry={() => void traffic.refetch()}
              />
            ) : (
              <SearchPerformanceChart
                rows={performanceRows}
                previousRows={previousRows}
                currentStartDate={traffic.data.performance.period?.from}
                previousStartDate={traffic.data.performance.period?.previousFrom}
                activeMetrics={activeMetrics}
                availableMetrics={BING_AVAILABLE_METRICS}
                engine="bing"
                compareEnabled={compareEnabled}
                onCompareChange={setCompareEnabled}
                ariaLabel="Daily Bing search performance"
                railAriaLabel="Bing performance summary"
                extraInsight={
                  perfDataThrough
                    ? {
                        label: 'Data through',
                        value: formatProviderDate(perfDataThrough),
                        detail: activeSince
                          ? `Active since ${formatProviderDate(activeSince)}`
                          : `${formatCount(activeDays)} active ${activeDays === 1 ? 'day' : 'days'} in range`,
                      }
                    : undefined
                }
                emptyMessage="No Bing search traffic was reported in this period."
              />
            )}
          </DashboardPanel>

          <DashboardPanel
            title="Search inventory"
            description="Top Bing queries and pages. This detail is normally updated weekly."
            action={
              <div className="dashboard-panel-actions">
                {inventory?.dataThrough && (
                  <PeriodBadge>Through {formatProviderDate(inventory.dataThrough)}</PeriodBadge>
                )}
                <ChartViewSwitch<BingInventoryView>
                  value={inventoryView}
                  options={INVENTORY_VIEWS}
                  onChange={setInventoryView}
                  label="Bing search inventory"
                />
              </div>
            }
          >
            {inventory?.status === 'unavailable' ? (
              <DashboardError
                title={`Bing ${inventoryView === 'queries' ? 'query' : 'page'} data is unavailable`}
                onRetry={() => void traffic.refetch()}
              />
            ) : (
              <SearchInventoryTable
                key={inventoryView}
                rows={inventoryItems}
                itemLabel={inventoryView === 'queries' ? 'Query' : 'Page'}
                emptyMessage={`No Bing ${inventoryView} were reported in this period.`}
                searchPlaceholder={inventoryView === 'queries' ? 'Filter queries' : 'Filter pages'}
                showPosition
                defaultPageSize={10}
              />
            )}
          </DashboardPanel>
        </>
      ) : null}

      <BingIssuesDialog
        open={issuesOpen}
        issues={traffic.data?.issues}
        onClose={() => setIssuesOpen(false)}
      />

      <Dialog.Root
        open={submitOpen}
        onOpenChange={(open) => {
          if (open) setSubmitOpen(true);
          else closeSubmissionDialog();
        }}
      >
        <Dialog className="arcops-settings-dialog bing-submission-dialog" size="base">
          <header className="arcops-settings-dialog-header">
            <Dialog.Title>Submit URLs to Bing</Dialog.Title>
            <Button
              variant="ghost"
              shape="square"
              size="sm"
              icon={FiX}
              type="button"
              aria-label="Close dialog"
              onClick={closeSubmissionDialog}
            />
          </header>
          <div className="arcops-settings-dialog-body">
            <p className="bing-submission-description">
              Request crawling for verified URLs on this product. This action reaches Bing only.
            </p>
            <form
              className="bing-submission-form"
              onSubmit={(event) => {
                event.preventDefault();
                if (urls.length > 0 && urls.length <= 500) submission.mutate();
              }}
            >
              <label htmlFor="bing-submission-urls">
                <span>URLs</span>
                <textarea
                  className="input bing-submission-textarea"
                  id="bing-submission-urls"
                  value={urlDraft}
                  onChange={(event) => {
                    setUrlDraft(event.target.value);
                    submission.reset();
                  }}
                  placeholder="https://example.com/updated-page"
                  spellCheck={false}
                  disabled={submission.isPending}
                />
              </label>
              <div className="bing-submission-meta">
                <span>
                  {formatCount(urls.length)} unique {urls.length === 1 ? 'URL' : 'URLs'} · one per
                  line · maximum 500
                </span>
                <PeriodBadge>{quotaLabel}</PeriodBadge>
              </div>
              {quota.isError && (
                <DashboardError
                  title="Bing submission quota is unavailable"
                  error={quota.error}
                  onRetry={() => void quota.refetch()}
                />
              )}
              {submission.isSuccess && (
                <div className="bing-submission-result is-success" role="status">
                  Bing accepted {formatCount(submission.data.urlCount)}{' '}
                  {submission.data.urlCount === 1 ? 'URL' : 'URLs'}.
                </div>
              )}
              {submission.isError && (
                <div className="bing-submission-result is-error" role="alert">
                  {submission.error.message}
                </div>
              )}
              <div className="bing-submission-dialog-actions">
                <Button
                  variant="secondary"
                  type="button"
                  disabled={submission.isPending}
                  onClick={closeSubmissionDialog}
                >
                  Cancel
                </Button>
                <Button
                  variant="primary"
                  type="submit"
                  loading={submission.isPending}
                  disabled={submission.isPending || urls.length === 0 || urls.length > 500}
                >
                  Submit to Bing
                </Button>
              </div>
            </form>
          </div>
        </Dialog>
      </Dialog.Root>
    </div>
  );
}

function BingSearchHealthPanel({
  crawl,
  issues,
  onRetry,
  onOpenIssues,
}: {
  crawl: BingTrafficPayload['crawl'];
  issues: BingTrafficPayload['issues'];
  onRetry: () => void;
  onOpenIssues: () => void;
}) {
  const crawlRows = crawl.rows ?? [];
  const latestCrawl = crawl.latest;
  const crawledPages = crawlRows.reduce((sum, row) => sum + row.crawledPages, 0);
  const crawlErrors = crawlRows.reduce((sum, row) => sum + row.crawlErrors, 0);
  return (
    <DashboardPanel
      title="Crawl and indexing"
      description="Latest index snapshot, selected-period crawl activity, and Bing's current issue list."
      action={
        crawl.dataThrough ? (
          <PeriodBadge>Through {formatProviderDate(crawl.dataThrough)}</PeriodBadge>
        ) : undefined
      }
    >
      {crawl.status === 'unavailable' ? (
        <DashboardError title="Bing crawl data is unavailable" onRetry={onRetry} />
      ) : crawlRows.length === 0 && !latestCrawl ? (
        <div className="state">No Bing crawl data was reported in this period.</div>
      ) : (
        <dl className="bing-crawl-summary">
          <div>
            <dt>Pages in index</dt>
            <dd>{latestCrawl ? formatCount(latestCrawl.indexedPages) : 'n/a'}</dd>
            <span>
              {latestCrawl
                ? `Snapshot from ${formatProviderDate(latestCrawl.date)}`
                : 'No index snapshot'}
            </span>
          </div>
          <div>
            <dt>Pages crawled</dt>
            <dd>{formatCount(crawledPages)}</dd>
            <span>Occurrences in selected period</span>
          </div>
          <div data-tone={crawlErrors > 0 ? 'warning' : 'neutral'}>
            <dt>Error occurrences</dt>
            <dd>{formatCount(crawlErrors)}</dd>
            <span>May repeat the same affected URL</span>
          </div>
        </dl>
      )}
      <BingIssueOverview issues={issues} onRetry={onRetry} onOpenIssues={onOpenIssues} />
    </DashboardPanel>
  );
}

function BingIssueOverview({
  issues,
  onRetry,
  onOpenIssues,
}: {
  issues: BingTrafficPayload['issues'];
  onRetry: () => void;
  onOpenIssues: () => void;
}) {
  if (issues.status === 'unavailable') {
    return (
      <div className="bing-current-issues">
        <DashboardError title="Bing's current issue list is unavailable" onRetry={onRetry} />
      </div>
    );
  }
  const hasIssues = issues.totalUrls > 0;
  return (
    <section className="bing-current-issues" aria-labelledby="bing-current-issues-title">
      <div className="search-health-status bing-current-issues-status">
        <IntegrationStatus
          variant={hasIssues ? 'warning' : 'success'}
          label={hasIssues ? 'Needs attention' : 'Healthy'}
        />
        <div>
          <strong id="bing-current-issues-title">
            {hasIssues
              ? `${formatCount(issues.totalUrls)} affected ${issues.totalUrls === 1 ? 'URL' : 'URLs'}`
              : 'No current crawl issues reported'}
          </strong>
          <span>
            {hasIssues
              ? `${formatCount(issues.categories.length)} ${issues.categories.length === 1 ? 'issue type' : 'issue types'} in Bing's current provider list`
              : 'Current provider list checked successfully'}
          </span>
        </div>
        {hasIssues && (
          <Button variant="secondary" size="sm" type="button" onClick={onOpenIssues}>
            View affected URLs
          </Button>
        )}
      </div>
      {hasIssues && (
        <ul className="bing-issue-categories">
          {issues.categories.slice(0, 4).map((category) => (
            <li key={category.code}>
              <div>
                <strong>{BING_ISSUE_META[category.code].label}</strong>
                <span>{BING_ISSUE_META[category.code].guidance}</span>
              </div>
              <span>
                {formatCount(category.count)} {category.count === 1 ? 'URL' : 'URLs'}
              </span>
            </li>
          ))}
          {issues.categories.length > 4 && (
            <li className="bing-issue-categories-more">
              <span>+{formatCount(issues.categories.length - 4)} more issue types</span>
            </li>
          )}
        </ul>
      )}
    </section>
  );
}

function BingIssuesDialog({
  open,
  issues,
  onClose,
}: {
  open: boolean;
  issues: BingTrafficPayload['issues'] | undefined;
  onClose: () => void;
}) {
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <Dialog className="arcops-settings-dialog bing-issues-dialog" size="base">
        <header className="arcops-settings-dialog-header">
          <Dialog.Title>Bing crawl issues</Dialog.Title>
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
        <div className="arcops-settings-dialog-body">
          <p className="bing-issues-description">
            Current affected URLs reported by Bing. Fixed issues can remain here for several days.
          </p>
          {issues && (
            <div className="bing-issues-meta">
              <span>
                {formatCount(issues.totalUrls)} affected {issues.totalUrls === 1 ? 'URL' : 'URLs'}
              </span>
              <span>Checked {formatTimestamp(issues.checkedAt)}</span>
            </div>
          )}
          <BingIssuesTable rows={issues?.rows ?? []} />
          {issues?.truncated && (
            <p className="bing-issues-limit">
              Showing the first {formatCount(issues.rows.length)} URLs, prioritized by severity and
              internal links.
            </p>
          )}
        </div>
      </Dialog>
    </Dialog.Root>
  );
}

function BingIssuesTable({ rows }: { rows: BingCrawlIssueRow[] }) {
  if (rows.length === 0) return <div className="state">No affected URLs were returned.</div>;
  return (
    <div className="arcops-data-table bing-issues-table-wrap">
      <table className="bing-issues-table">
        <thead>
          <tr>
            <th>URL</th>
            <th>Issue</th>
            <th className="num">HTTP</th>
            <th className="num">Inlinks</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.url}>
              <td title={row.url}>{compactUrl(row.url)}</td>
              <td>{row.issues.map((code) => BING_ISSUE_META[code].label).join(', ')}</td>
              <td className="num">{row.httpCode ?? 'n/a'}</td>
              <td className="num">{formatCount(row.inLinks)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function sumMetric(rows: BingTrafficRow[], metric: 'clicks' | 'impressions'): number {
  return rows.reduce((sum, row) => sum + row[metric], 0);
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

function formatQuota(value: number | null | undefined): string {
  return value == null ? 'unknown' : formatCount(value);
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

function compactUrl(value: string): string {
  try {
    const url = new URL(value);
    return `${url.pathname}${url.search}`;
  } catch {
    return value;
  }
}
