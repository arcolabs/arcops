import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Button } from '@cloudflare/kumo/components/button';
import {
  ArrowsClockwiseIcon as FiRefreshCw,
  CheckIcon,
  CopyIcon,
  DownloadSimpleIcon,
  PlusIcon,
} from '@phosphor-icons/react';

import { copyToClipboard } from '@/lib/clipboard';
import { utcDayKey } from '@/lib/utc-day';
import { ChartViewSwitch, formatChartDate } from '@/ui/chart-utils';
import {
  DashboardError,
  DashboardLoading,
  DashboardMetric,
  DashboardPanel,
  DashboardStateNotice,
  PeriodBadge,
} from '@/ui/dashboard';
import { ArcopsEChart, trendAxisPointer, type ArcopsEChartOption } from '@/ui/echart';
import { formatCount } from '@/ui/format';
import {
  siteAuthorityPlacementsQueryOptions,
  siteAuthorityQueryOptions,
  type AuthorityPlacement,
  type AuthorityPlacementsPayload,
  type AuthoritySnapshotsPayload,
  type AuthorityUnclaimedChannel,
} from '@/ui/query-options';
import { apiFetch } from '@/ui/query-request';
import { useWorkspaceRoute } from '@/ui/workspace-route';
import {
  buildBrokenTargetsCsv,
  formatBrokenTargetDiagnosticsText,
  formatBrokenTargetStatusLabel,
  formatRedirectChainSummary,
  formatUtcTimestamp,
  groupBrokenTargets,
  type BrokenTargetFilter,
  type BrokenTargetGroup,
} from './authority-broken-targets';
import {
  AuthorityPlacementDialog,
  type PlacementFormSubmitPayload,
  type PlacementStatusOption,
} from './authority-placement-dialog';
import { RankedList, SplitPanel } from './shared';

type PlacementFilter =
  | 'all'
  | 'live'
  | 'submitted'
  | 'needs_verification'
  | 'lost'
  | 'rejected'
  | 'unclaimed';

type AuthorityPlacementRow = Omit<AuthorityPlacement, 'status'> & {
  status: PlacementStatusOption;
  costCents?: number | null;
  badgeRequired?: boolean;
  followUpAt?: string | null;
  ownerChannel?: string | null;
  inboxThreadId?: number | null;
  lastVerifyStatus?: string | null;
  lastVerifyHttpCode?: number | null;
  consecutiveVerifyMisses?: number;
  indexedInSnapshot?: boolean;
  conversions28d?: number;
  revenueCents28d?: number;
};

type AuthorityPlacementsSummaryExtended = AuthorityPlacementsPayload['summary'] & {
  needsVerification?: number;
  planned?: number;
};

type AuthorityPlacementsPayloadExtended = Omit<
  AuthorityPlacementsPayload,
  'placements' | 'summary'
> & {
  placements: AuthorityPlacementRow[];
  summary: AuthorityPlacementsSummaryExtended;
};

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return 'never';
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return 'recently';
  const diffMin = Math.round((Date.now() - date.getTime()) / 60_000);
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return utcDayKey(date);
}

function compactUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const path = `${parsed.pathname}${parsed.search}`;
    return path === '/' ? parsed.hostname : `${parsed.hostname}${path}`;
  } catch {
    return rawUrl;
  }
}

function formatDr(value: number): string {
  return Number.isInteger(value) ? formatCount(value) : value.toFixed(1);
}

function formatUsdCents(cents: number): string {
  const dollars = cents / 100;
  return Number.isInteger(dollars) ? `$${formatCount(dollars)}` : `$${dollars.toFixed(2)}`;
}

function formatVerifyStatusLabel(
  status: string,
  httpCode: number | null | undefined,
): string | null {
  if (status === 'verified') return null;
  const labels: Record<string, string> = {
    missing_link: 'Link missing',
    http_error: httpCode != null ? `HTTP ${httpCode}` : 'HTTP error',
    cf_blocked: httpCode != null ? `Blocked (${httpCode})` : 'Blocked',
    js_rendered: httpCode != null ? `JS page (${httpCode})` : 'JS page',
    timeout: 'Timeout',
  };
  return labels[status] ?? status.replaceAll('_', ' ');
}

function formatPlacementKind(kind: AuthorityPlacement['kind']): string {
  if (kind === 'registry') return 'Registry';
  if (kind === 'article') return 'Article';
  return 'Directory';
}

function formatPlacementBadge(placement: AuthorityPlacementRow): string {
  if (placement.status === 'live') {
    if (placement.linkRel === 'dofollow') return 'Live · Dofollow';
    if (placement.linkRel === 'nofollow') return 'Live · Nofollow';
    return 'Live';
  }
  if (placement.status === 'needs_verification') return 'Needs verification';
  if (placement.status === 'planned') return 'Planned';
  if (placement.status === 'submitted') return 'Submitted';
  if (placement.status === 'lost') return 'Lost';
  return 'Rejected';
}

function placementBadgeClass(placement: AuthorityPlacementRow): string {
  if (placement.status === 'live') {
    return placement.linkRel === 'nofollow' ? 'chip' : 'chip c-ok';
  }
  if (
    placement.status === 'lost' ||
    placement.status === 'rejected' ||
    placement.status === 'needs_verification'
  ) {
    return 'chip c-warn';
  }
  return 'chip';
}

function formatTargetCoverage(targetUrls: string[]): string {
  if (targetUrls.length === 0) return '';
  if (targetUrls.length === 1) return compactUrl(targetUrls[0]);
  const preview = targetUrls.slice(0, 2).map(compactUrl).join(', ');
  const extra = targetUrls.length > 2 ? ` +${targetUrls.length - 2} more` : '';
  return `${formatCount(targetUrls.length)} targets (${preview}${extra})`;
}

function safeExternalHref(rawUrl: string | null | undefined): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return null;
  return trimmed;
}

function AuthorityPlacementsPanel({
  workspaceId,
  siteId,
  readOnly,
}: {
  workspaceId: string;
  siteId: number;
  readOnly: boolean;
}) {
  const route = useWorkspaceRoute();
  const [filter, setFilter] = useState<PlacementFilter | null>(null);
  const [logDialogOpen, setLogDialogOpen] = useState(false);
  const [claimingKey, setClaimingKey] = useState<string | null>(null);
  useEffect(() => {
    setFilter(null);
    setLogDialogOpen(false);
    setClaimingKey(null);
  }, [siteId]);
  const queryClient = useQueryClient();
  const placementsKey = siteAuthorityPlacementsQueryOptions(workspaceId, siteId).queryKey;
  const placementsQuery = useQuery({
    ...siteAuthorityPlacementsQueryOptions(workspaceId, siteId),
    enabled: siteId > 0,
  });

  const verifyMutation = useMutation({
    mutationFn: () =>
      apiFetch<AuthorityPlacementsPayloadExtended>(`/api/sites/${siteId}/authority/placements`, {
        method: 'POST',
        body: JSON.stringify({ action: 'verify_live' }),
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(placementsKey, data as unknown as AuthorityPlacementsPayload);
    },
  });

  const createPlacementMutation = useMutation({
    mutationFn: (payload: PlacementFormSubmitPayload) =>
      apiFetch<AuthorityPlacementsPayloadExtended>(`/api/sites/${siteId}/authority/placements`, {
        method: 'POST',
        body: JSON.stringify({ placements: [payload] }),
      }),
    onSuccess: (data) => {
      queryClient.setQueryData(placementsKey, data as unknown as AuthorityPlacementsPayload);
      setLogDialogOpen(false);
    },
  });

  const claimChannelMutation = useMutation({
    mutationFn: (channel: AuthorityUnclaimedChannel) => {
      const key = `${channel.kind}:${channel.sourceDomain}`;
      setClaimingKey(key);
      return apiFetch<AuthorityPlacementsPayloadExtended>(
        `/api/sites/${siteId}/authority/placements`,
        {
          method: 'POST',
          body: JSON.stringify({
            placements: [
              {
                kind: channel.kind,
                sourceDomain: channel.sourceDomain,
                title: channel.name,
                status: 'submitted',
                linkRel: channel.expectedLinkRel,
              },
            ],
          }),
        },
      );
    },
    onSuccess: (data) => {
      queryClient.setQueryData(placementsKey, data as unknown as AuthorityPlacementsPayload);
    },
    onSettled: () => {
      setClaimingKey(null);
    },
  });

  if (placementsQuery.isPending) {
    return null;
  }

  if (placementsQuery.isError) {
    return (
      <DashboardPanel title="Placements">
        <DashboardError
          title="Placements could not be loaded"
          error={placementsQuery.error}
          onRetry={() => void placementsQuery.refetch()}
        />
      </DashboardPanel>
    );
  }

  const data = placementsQuery.data as AuthorityPlacementsPayloadExtended;
  const { placements, unclaimedChannels, summary } = data;
  const needsVerificationCount =
    summary.needsVerification ??
    placements.filter((item) => item.status === 'needs_verification').length;
  const lostCount = summary.lost ?? placements.filter((item) => item.status === 'lost').length;
  const rejectedCount =
    summary.rejected ?? placements.filter((item) => item.status === 'rejected').length;
  const effectiveFilter: PlacementFilter =
    filter ?? (summary.total === 0 && summary.unclaimed > 0 ? 'unclaimed' : 'all');
  const filteredPlacements = placements.filter((item) => {
    if (effectiveFilter === 'live') return item.status === 'live';
    if (effectiveFilter === 'submitted') return item.status === 'submitted';
    if (effectiveFilter === 'needs_verification') return item.status === 'needs_verification';
    if (effectiveFilter === 'lost') return item.status === 'lost';
    if (effectiveFilter === 'rejected') return item.status === 'rejected';
    return true;
  });

  return (
    <DashboardPanel
      title="Placements"
      action={
        <div className="dashboard-panel-actions">
          <ChartViewSwitch<PlacementFilter>
            value={effectiveFilter}
            options={[
              { value: 'all', label: `Claimed (${formatCount(summary.total)})` },
              { value: 'live', label: `Live (${formatCount(summary.live)})` },
              { value: 'submitted', label: `Submitted (${formatCount(summary.submitted)})` },
              {
                value: 'needs_verification',
                label: `Needs verification (${formatCount(needsVerificationCount)})`,
              },
              { value: 'lost', label: `Lost (${formatCount(lostCount)})` },
              { value: 'rejected', label: `Rejected (${formatCount(rejectedCount)})` },
              { value: 'unclaimed', label: `Unclaimed (${formatCount(summary.unclaimed)})` },
            ]}
            onChange={setFilter}
            label="Placement filter"
          />
          {!readOnly && (
            <Button
              variant="secondary"
              size="sm"
              icon={PlusIcon}
              type="button"
              onClick={() => {
                createPlacementMutation.reset();
                setLogDialogOpen(true);
              }}
            >
              Log placement
            </Button>
          )}
          {!readOnly && summary.total > 0 && (
            <button
              className="gsc-sync-button"
              type="button"
              disabled={verifyMutation.isPending}
              onClick={() => verifyMutation.mutate()}
            >
              <FiRefreshCw
                className={verifyMutation.isPending ? 'spinning' : ''}
                aria-hidden="true"
              />
              {verifyMutation.isPending ? 'Verifying' : 'Verify live'}
            </button>
          )}
        </div>
      }
    >
      {verifyMutation.isError && (
        <div className="gsc-diagnostic" role="alert">
          <strong>Live verification could not complete</strong>
          <span>
            {verifyMutation.error instanceof Error
              ? verifyMutation.error.message
              : 'Try again in a moment.'}
          </span>
        </div>
      )}

      {claimChannelMutation.isError && (
        <div className="gsc-diagnostic" role="alert">
          <strong>Could not claim channel</strong>
          <span>
            {claimChannelMutation.error instanceof Error
              ? claimChannelMutation.error.message
              : 'Try again in a moment.'}
          </span>
        </div>
      )}

      {effectiveFilter === 'unclaimed' ? (
        unclaimedChannels.length === 0 ? (
          <div className="gsc-opportunity-empty">
            <strong>All curated channels claimed.</strong>
            <span>
              This product has active or submitted placements across every verified channel in the
              workspace catalog.
            </span>
          </div>
        ) : (
          <div className="ranked-list has-header">
            <div className="ranked-head">
              <span>Recommended channel</span>
              <span className="ranked-head-values">
                <span>Status</span>
              </span>
            </div>
            {unclaimedChannels.map((channel) => {
              const channelKey = `${channel.kind}:${channel.sourceDomain}`;
              const submissionHref = safeExternalHref(channel.submissionUrl);
              const isClaiming = claimingKey === channelKey;
              return (
                <div className="ranked-row" key={channelKey}>
                  <div className="ranked-copy">
                    <span className="ranked-label" title={channel.name}>
                      {submissionHref ? (
                        <a href={submissionHref} target="_blank" rel="noopener noreferrer">
                          {channel.name}
                        </a>
                      ) : (
                        <span>{channel.name}</span>
                      )}
                    </span>
                    <small>
                      {formatPlacementKind(channel.kind)} · {channel.sourceDomain}
                      {channel.claimedBySiteCount > 0
                        ? ` · Used by ${formatCount(channel.claimedBySiteCount)} sibling ${channel.claimedBySiteCount === 1 ? 'product' : 'products'}`
                        : ' · Curated no-badge channel'}
                    </small>
                  </div>
                  <div className="arcops-authority-placement-actions">
                    <span className="chip">
                      {channel.expectedLinkRel === 'dofollow'
                        ? 'Unclaimed · Dofollow'
                        : 'Unclaimed'}
                    </span>
                    {!readOnly && (
                      <Button
                        variant="secondary"
                        size="sm"
                        type="button"
                        loading={isClaiming}
                        disabled={claimChannelMutation.isPending}
                        onClick={() => claimChannelMutation.mutate(channel)}
                      >
                        {isClaiming ? 'Claiming' : 'Claim'}
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )
      ) : filteredPlacements.length === 0 ? (
        <div className="gsc-opportunity-empty">
          <strong>No placements in this view.</strong>
          <span>
            Switch filters or inspect Unclaimed channels to see recommended registries, community
            sites, and directories.
          </span>
        </div>
      ) : (
        <div className="ranked-list has-header">
          <div className="ranked-head">
            <span>Placement &amp; target coverage</span>
            <span className="ranked-head-values">
              <span>Status</span>
            </span>
          </div>
          {filteredPlacements.map((placement) => {
            const coverageLabel = formatTargetCoverage(placement.targetUrls);
            const listingHref = safeExternalHref(placement.listingUrl);
            const verifyWarning = placement.lastVerifyStatus
              ? formatVerifyStatusLabel(placement.lastVerifyStatus, placement.lastVerifyHttpCode)
              : null;
            const hasMetaChips =
              (placement.costCents != null && placement.costCents > 0) ||
              placement.indexedInSnapshot === true ||
              (placement.revenueCents28d != null && placement.revenueCents28d > 0) ||
              verifyWarning != null ||
              placement.inboxThreadId != null ||
              placement.badgeRequired === true;
            return (
              <div className="ranked-row" key={placement.placementKey}>
                <div className="ranked-copy">
                  <span className="ranked-label" title={listingHref || placement.title}>
                    {listingHref ? (
                      <a href={listingHref} target="_blank" rel="noopener noreferrer">
                        {placement.title}
                      </a>
                    ) : (
                      <span>{placement.title}</span>
                    )}
                  </span>
                  <small title={placement.targetUrls.join('\n')}>
                    {formatPlacementKind(placement.kind)} · {placement.sourceDomain}
                    {coverageLabel ? ` · ${coverageLabel}` : ''}
                    {' · '}Submitted {formatTimestamp(placement.submittedAt)}
                    {placement.verifiedAt
                      ? ` · Verified ${formatTimestamp(placement.verifiedAt)}`
                      : ''}
                    {placement.referralSessions28d > 0
                      ? ` · ${formatCount(placement.referralSessions28d)} referral ${placement.referralSessions28d === 1 ? 'session' : 'sessions'} (28d)`
                      : ''}
                  </small>
                  {hasMetaChips && (
                    <div className="arcops-authority-placement-meta">
                      {placement.costCents != null && placement.costCents > 0 && (
                        <span className="arcops-authority-meta-chip">
                          {formatUsdCents(placement.costCents)}
                        </span>
                      )}
                      {placement.indexedInSnapshot === true && (
                        <span className="arcops-authority-meta-chip is-positive">Indexed</span>
                      )}
                      {placement.revenueCents28d != null && placement.revenueCents28d > 0 && (
                        <span className="arcops-authority-meta-chip is-positive">
                          {formatUsdCents(placement.revenueCents28d)} rev (28d)
                          {placement.conversions28d != null && placement.conversions28d > 0
                            ? ` · ${formatCount(placement.conversions28d)} conv`
                            : ''}
                        </span>
                      )}
                      {placement.badgeRequired === true && (
                        <span className="arcops-authority-meta-chip">Badge required</span>
                      )}
                      {verifyWarning && (
                        <span className="arcops-authority-meta-chip is-warning">
                          {verifyWarning}
                        </span>
                      )}
                      {placement.inboxThreadId != null && (
                        <span className="arcops-authority-meta-chip">
                          <Link
                            to={route.path('/inbox')}
                            search={{ site: siteId, mailThread: placement.inboxThreadId } as never}
                            className="arcops-authority-meta-link"
                          >
                            Thread #{placement.inboxThreadId}
                          </Link>
                        </span>
                      )}
                    </div>
                  )}
                  {placement.notes && (
                    <div className="arcops-authority-placement-note">{placement.notes}</div>
                  )}
                </div>
                <span className="ranked-value">
                  <span className={placementBadgeClass(placement)}>
                    {formatPlacementBadge(placement)}
                  </span>
                </span>
              </div>
            );
          })}
        </div>
      )}

      <AuthorityPlacementDialog
        open={logDialogOpen}
        pending={createPlacementMutation.isPending}
        error={
          createPlacementMutation.isError
            ? createPlacementMutation.error instanceof Error
              ? createPlacementMutation.error.message
              : 'Could not save placement.'
            : null
        }
        onOpenChange={setLogDialogOpen}
        onSubmit={(payload) => createPlacementMutation.mutate(payload)}
      />
    </DashboardPanel>
  );
}

export function AuthorityView({
  workspaceId,
  siteId,
  readOnly = false,
  onOpenWork,
}: {
  workspaceId: string;
  siteId: number;
  readOnly?: boolean;
  onOpenWork?: (workUid?: string) => void;
}) {
  const route = useWorkspaceRoute();
  const queryClient = useQueryClient();
  const queryKey = siteAuthorityQueryOptions(workspaceId, siteId).queryKey;
  const [brokenFilter, setBrokenFilter] = useState<BrokenTargetFilter>('all');
  const [expandedSources, setExpandedSources] = useState<Record<string, boolean>>({});
  const [recheckingUrl, setRecheckingUrl] = useState<string | null>(null);
  const [copiedTargetUrl, setCopiedTargetUrl] = useState<string | null>(null);
  const [recheckNotice, setRecheckNotice] = useState<string | null>(null);
  const query = useQuery({
    ...siteAuthorityQueryOptions(workspaceId, siteId),
    enabled: siteId > 0,
  });

  const refreshMutation = useMutation({
    mutationFn: () =>
      apiFetch<AuthoritySnapshotsPayload>(`/api/sites/${siteId}/authority/snapshots`, {
        method: 'POST',
      }),
    onSuccess: (data) => {
      setRecheckNotice(null);
      queryClient.setQueryData(queryKey, data);
    },
  });

  const recheckMutation = useMutation({
    mutationFn: (targetUrl?: string) => {
      setRecheckingUrl(targetUrl ?? '__all__');
      return apiFetch<AuthoritySnapshotsPayload>(`/api/sites/${siteId}/authority/snapshots`, {
        method: 'POST',
        body: JSON.stringify({
          action: 'recheck_broken',
          ...(targetUrl ? { targetUrl } : {}),
        }),
      });
    },
    onSuccess: (data) => {
      queryClient.setQueryData(queryKey, data);
      const summary = data.recheck;
      if (summary) {
        const checkedAt = formatUtcTimestamp(summary.verifiedAt);
        if (summary.targetUrl) {
          const outcomeText =
            summary.targetOutcome === 'resolved'
              ? `now resolved (HTTP ${summary.statusCode ?? 200})`
              : summary.statusCode != null
                ? `still failing (HTTP ${summary.statusCode})`
                : 'still failing (probe error)';
          setRecheckNotice(
            `Re-checked ${compactUrl(summary.targetUrl)} at ${checkedAt}: ${outcomeText}.`,
          );
        } else {
          setRecheckNotice(
            `Re-checked ${formatCount(summary.checkedCount)} ${summary.checkedCount === 1 ? 'target' : 'targets'} at ${checkedAt}: ${formatCount(summary.resolvedCount)} resolved, ${formatCount(summary.activeCount)} still broken.`,
          );
        }
      }
    },
    onSettled: () => {
      setRecheckingUrl(null);
    },
  });

  useEffect(() => {
    setBrokenFilter('all');
    setExpandedSources({});
    setRecheckNotice(null);
  }, [siteId]);

  if (!siteId) {
    return (
      <div className="site-dashboard">
        <DashboardStateNotice
          title="Select a product"
          body="Choose a product to inspect its referring domains, backlink footprint, and target health."
        />
      </div>
    );
  }

  if (query.isPending) {
    return (
      <DashboardLoading
        title="Authority"
        metrics={4}
        panels={2}
        showHeader={false}
        toolbar={!readOnly}
      />
    );
  }

  if (query.isError) {
    return (
      <div className="site-dashboard">
        <DashboardError
          title="Authority snapshots could not be loaded"
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </div>
    );
  }

  if (query.data.capability.status === 'blocked') {
    return (
      <div className="site-dashboard">
        <DashboardStateNotice
          title="Authority is unavailable"
          body={query.data.capability.reason || 'Research capability or spend is blocked.'}
        />
        <AuthorityPlacementsPanel workspaceId={workspaceId} siteId={siteId} readOnly={readOnly} />
      </div>
    );
  }

  const snapshots = query.data.snapshots;
  const refreshing = refreshMutation.isPending || (query.isFetching && !query.isPending);

  if (!snapshots.length) {
    return (
      <div className="site-dashboard">
        {refreshMutation.isError && (
          <div className="gsc-diagnostic" role="alert">
            <strong>Could not refresh authority snapshot</strong>
            <span>
              {refreshMutation.error instanceof Error
                ? refreshMutation.error.message
                : 'Provider request could not complete.'}
            </span>
          </div>
        )}
        <DashboardStateNotice
          title="No authority snapshot yet."
          body="Capture a weekly baseline of Domain Rating, referring domains, live backlinks, and broken targets using Arcops's built-in backlink index, no extra API keys required."
          action={
            !readOnly ? (
              <div className="dashboard-panel-actions">
                <button
                  className="gsc-sync-button"
                  type="button"
                  disabled={refreshMutation.isPending}
                  onClick={() => refreshMutation.mutate()}
                >
                  <FiRefreshCw
                    className={refreshMutation.isPending ? 'spinning' : ''}
                    aria-hidden="true"
                  />
                  {refreshMutation.isPending ? 'Inspecting authority' : 'Fetch snapshot'}
                </button>
              </div>
            ) : undefined
          }
        />
        <AuthorityPlacementsPanel workspaceId={workspaceId} siteId={siteId} readOnly={readOnly} />
      </div>
    );
  }

  const latest = snapshots[0];
  const fourWeeksAgo = snapshots.find(
    (row) =>
      new Date(row.weekStart).getTime() <= new Date(latest.weekStart).getTime() - 28 * 86_400_000,
  );
  const delta = fourWeeksAgo ? latest.referringDomains - fourWeeksAgo.referringDomains : null;
  const share =
    latest.dofollowReferringDomains !== null && latest.referringDomains > 0
      ? Math.round((latest.dofollowReferringDomains / latest.referringDomains) * 100)
      : null;
  const trend = [...snapshots].reverse();
  const hasDrSeries = trend.some((row) => row.domainRating != null);

  const option: ArcopsEChartOption = {
    grid: { top: 18, right: hasDrSeries ? 44 : 18, bottom: 28, left: 48 },
    tooltip: {
      trigger: 'axis',
      axisPointer: trendAxisPointer(),
      backgroundColor: 'var(--surface)',
      borderColor: 'var(--border-strong)',
      textStyle: { color: 'var(--text)' },
      valueFormatter: (value: unknown) => (value == null ? '' : formatCount(Number(value))),
    },
    xAxis: {
      type: 'category',
      data: trend.map((row) => row.weekStart.slice(0, 10)),
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        color: 'var(--text-2)',
        hideOverlap: true,
        formatter: (value: string) => formatChartDate(value),
      },
    },
    yAxis: hasDrSeries
      ? [
          {
            type: 'value',
            min: 0,
            minInterval: 1,
            splitLine: { lineStyle: { color: 'var(--border-soft)' } },
            axisLabel: { color: 'var(--text-2)' },
          },
          {
            type: 'value',
            name: 'DR',
            nameTextStyle: { color: 'var(--text-2)', fontSize: 11 },
            min: 0,
            max: 100,
            splitLine: { show: false },
            axisLabel: { color: 'var(--text-2)' },
          },
        ]
      : {
          type: 'value',
          min: 0,
          minInterval: 1,
          splitLine: { lineStyle: { color: 'var(--border-soft)' } },
          axisLabel: { color: 'var(--text-2)' },
        },
    series: [
      trend.length === 1
        ? {
            type: 'bar',
            name: 'Referring domains',
            yAxisIndex: 0,
            data: trend.map((row) => row.referringDomains),
            barMaxWidth: 44,
            itemStyle: { color: '#18181b', borderRadius: [6, 6, 0, 0] },
          }
        : {
            type: 'line',
            name: 'Referring domains',
            yAxisIndex: 0,
            data: trend.map((row) => row.referringDomains),
            smooth: true,
            showSymbol: trend.length <= 4,
            symbolSize: 6,
            lineStyle: { color: '#18181b', width: 2.2 },
            itemStyle: { color: '#18181b' },
            areaStyle: { color: 'rgba(24, 24, 27, 0.06)' },
          },
      ...(hasDrSeries
        ? [
            {
              type: 'line' as const,
              name: 'DR',
              yAxisIndex: 1,
              data: trend.map((row) => row.domainRating ?? null),
              smooth: true,
              connectNulls: true,
              showSymbol: trend.length <= 8,
              symbolSize: 5,
              lineStyle: { color: '#71717a', width: 1.8, type: 'dashed' as const },
              itemStyle: { color: '#71717a' },
            },
          ]
        : []),
    ],
  };

  const domains = latest.topReferringDomains ?? [];
  const topTargets = latest.topTargets ?? [];
  const brokenTargets = latest.brokenTargets ?? [];
  const resolvedBrokenTargets = latest.resolvedBrokenTargets ?? [];
  const brokenTargetDiagnostics = latest.brokenTargetDiagnostics ?? {};
  const brokenGroups = groupBrokenTargets(
    brokenTargets,
    resolvedBrokenTargets,
    brokenTargetDiagnostics,
  );
  const activeGroups = brokenGroups.filter((group) => group.state === 'active');
  const resolvedGroups = brokenGroups.filter((group) => group.state === 'resolved');
  const countByCategory = {
    '404': activeGroups.filter((g) => g.category === '404').length,
    '403': activeGroups.filter((g) => g.category === '403').length,
    '401': activeGroups.filter((g) => g.category === '401').length,
    other: activeGroups.filter((g) => g.category === 'other').length,
    resolved: resolvedGroups.length,
  };
  const effectiveBrokenFilter: BrokenTargetFilter =
    brokenFilter === 'all' && activeGroups.length === 0 && resolvedGroups.length > 0
      ? 'resolved'
      : brokenFilter !== 'all' && countByCategory[brokenFilter] === 0
        ? activeGroups.length > 0
          ? 'all'
          : 'resolved'
        : brokenFilter;
  const visibleBrokenGroups =
    effectiveBrokenFilter === 'all'
      ? activeGroups
      : brokenGroups.filter((group) => group.category === effectiveBrokenFilter);
  const exportGroups = effectiveBrokenFilter === 'all' ? brokenGroups : visibleBrokenGroups;
  const brokenFilterOptions: Array<{ value: BrokenTargetFilter; label: string }> = [
    { value: 'all', label: `Active (${formatCount(activeGroups.length)})` },
    ...(countByCategory['404'] > 0
      ? [{ value: '404' as const, label: `404 (${formatCount(countByCategory['404'])})` }]
      : []),
    ...(countByCategory['403'] > 0
      ? [{ value: '403' as const, label: `403 (${formatCount(countByCategory['403'])})` }]
      : []),
    ...(countByCategory['401'] > 0
      ? [{ value: '401' as const, label: `401 (${formatCount(countByCategory['401'])})` }]
      : []),
    ...(countByCategory.other > 0
      ? [{ value: 'other' as const, label: `Other (${formatCount(countByCategory.other)})` }]
      : []),
    ...(countByCategory.resolved > 0
      ? [
          {
            value: 'resolved' as const,
            label: `Resolved (${formatCount(countByCategory.resolved)})`,
          },
        ]
      : []),
  ];

  const handleExportCsv = () => {
    if (exportGroups.length === 0 || typeof window === 'undefined') return;
    const csv = buildBrokenTargetsCsv(exportGroups);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = `authority-broken-targets-${utcDayKey(new Date())}.csv`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(objectUrl);
  };

  const handleCopyGroupDiagnostics = async (group: BrokenTargetGroup) => {
    const copied = await copyToClipboard(formatBrokenTargetDiagnosticsText(group));
    if (!copied) return;
    setCopiedTargetUrl(group.url);
    window.setTimeout(() => {
      setCopiedTargetUrl((current) => (current === group.url ? null : current));
    }, 1800);
  };

  const hasAttentionItems = latest.brokenBacklinks > 0 || latest.spamScore >= 50;
  const netWeekDelta = latest.newReferringDomains - latest.lostReferringDomains;
  const linksPerDomain =
    latest.referringDomains > 0 ? (latest.backlinks / latest.referringDomains).toFixed(1) : '0.0';

  return (
    <div className="site-dashboard">
      <div className="gsc-status-line">
        <span className={hasAttentionItems ? 'chip c-warn' : 'chip c-ok'}>
          {latest.brokenBacklinks > 0
            ? `${formatCount(latest.brokenBacklinks)} broken`
            : latest.spamScore >= 50
              ? `Spam score ${latest.spamScore}`
              : 'Healthy'}
        </span>
        {latest.domainRating != null && (
          <>
            <span>DR {formatDr(latest.domainRating)}</span>
            <span>·</span>
          </>
        )}
        <span>Week of {latest.weekStart.slice(0, 10)}</span>
        <span>·</span>
        <span>Spam score {latest.spamScore}/100</span>
        <span className="gsc-status-spacer" />
        <span>Updated {formatTimestamp(latest.fetchedAt)}</span>
        {!readOnly && (
          <button
            className="gsc-sync-button"
            type="button"
            disabled={refreshing}
            onClick={() => refreshMutation.mutate()}
          >
            <FiRefreshCw className={refreshing ? 'spinning' : ''} aria-hidden="true" />
            {refreshMutation.isPending ? 'Refreshing' : 'Refresh'}
          </button>
        )}
      </div>

      {refreshMutation.isError && (
        <div className="gsc-diagnostic" role="alert">
          <strong>Authority refresh could not complete</strong>
          <span>
            {refreshMutation.error instanceof Error
              ? refreshMutation.error.message
              : 'Try again in a moment.'}
          </span>
        </div>
      )}

      <div className="dashboard-metrics">
        <DashboardMetric
          label={latest.domainRating != null ? 'Domain Rating (DR)' : 'Domain rank'}
          value={
            latest.domainRating != null
              ? formatDr(latest.domainRating)
              : latest.rank != null
                ? formatCount(latest.rank)
                : '0'
          }
          detail={
            latest.domainRating != null
              ? latest.ahrefsRank != null && latest.ahrefsRank > 0
                ? `Ahrefs #${formatCount(latest.ahrefsRank)}`
                : 'Ahrefs 0-100 scale'
              : 'DataForSEO 0-1000 scale'
          }
          tone={latest.domainRating != null && latest.domainRating >= 20 ? 'positive' : 'neutral'}
        />
        <DashboardMetric
          label="Referring domains"
          value={formatCount(latest.referringDomains)}
          detail={
            delta !== null
              ? `${delta >= 0 ? '+' : ''}${formatCount(delta)} in 4 weeks`
              : latest.referringMainDomains != null && latest.referringMainDomains > 0
                ? `${formatCount(latest.referringMainDomains)} main domains`
                : 'Weekly baseline'
          }
          tone={delta !== null && delta > 0 ? 'positive' : 'neutral'}
        />
        <DashboardMetric
          label="Total backlinks"
          value={formatCount(latest.backlinks)}
          detail={
            share !== null ? `${share}% dofollow share` : `${linksPerDomain}x links per domain`
          }
          tone={share !== null && share >= 50 ? 'positive' : 'neutral'}
        />
        <DashboardMetric
          label="7-day movement"
          value={`${netWeekDelta >= 0 ? '+' : ''}${formatCount(netWeekDelta)}`}
          detail={`+${formatCount(latest.newReferringDomains)} new · -${formatCount(latest.lostReferringDomains)} lost`}
          tone={
            latest.brokenBacklinks > 0 || netWeekDelta < 0
              ? 'warning'
              : netWeekDelta > 0
                ? 'positive'
                : 'neutral'
          }
        />
      </div>

      {latest.referringDomains === 0 && !readOnly && route.slug && (
        <DashboardStateNotice
          title="No referring domains yet."
          body="Start building authority through vetted directories, launch platforms, and relevant community placements."
        />
      )}

      <DashboardPanel
        title="Referring domains over time"
        action={
          <PeriodBadge>
            {formatCount(snapshots.length)} {snapshots.length === 1 ? 'week' : 'weeks'}
          </PeriodBadge>
        }
      >
        <div className="chart-analysis-layout">
          <ArcopsEChart option={option} ariaLabel="Weekly referring domains" />
          <aside className="chart-insights" aria-label="Authority snapshot summary">
            <span className="chart-insights-kicker">Latest snapshot</span>
            <div className="chart-insight-primary">
              <strong>{formatCount(latest.referringDomains)}</strong>
              <span>Referring domains · week of {latest.weekStart.slice(0, 10)}</span>
            </div>
            <div className="chart-insight-list">
              {latest.domainRating != null && (
                <div className="chart-insight-row">
                  <span>Domain Rating (DR)</span>
                  <strong>{formatDr(latest.domainRating)}/100</strong>
                  <small>
                    {latest.ahrefsRank != null && latest.ahrefsRank > 0
                      ? `Ahrefs global rank #${formatCount(latest.ahrefsRank)}`
                      : 'Ahrefs link authority'}
                  </small>
                </div>
              )}
              <div className="chart-insight-row">
                <span>7-day net change</span>
                <strong>
                  {netWeekDelta >= 0 ? `+${formatCount(netWeekDelta)}` : formatCount(netWeekDelta)}
                </strong>
                <small>
                  +{formatCount(latest.newReferringDomains)} new · -
                  {formatCount(latest.lostReferringDomains)} lost
                </small>
              </div>
              <div className="chart-insight-row">
                <span>Link density</span>
                <strong>{linksPerDomain}x</strong>
                <small>{formatCount(latest.backlinks)} total inbound links</small>
              </div>
              <div className="chart-insight-row">
                <span>Spam score</span>
                <strong>{latest.spamScore}/100</strong>
                <small>
                  {latest.spamScore >= 50 ? 'Review referring sources' : 'Within normal threshold'}
                </small>
              </div>
            </div>
          </aside>
        </div>
      </DashboardPanel>

      <AuthorityPlacementsPanel workspaceId={workspaceId} siteId={siteId} readOnly={readOnly} />

      <DashboardPanel
        title="Needs attention"
        action={
          <div className="dashboard-panel-actions">
            <PeriodBadge>
              {activeGroups.length > 0
                ? `${formatCount(activeGroups.length)} ${activeGroups.length === 1 ? 'target' : 'targets'} (${formatCount(latest.brokenBacklinks)} broken)`
                : latest.brokenBacklinks > 0
                  ? `${formatCount(latest.brokenBacklinks)} broken`
                  : resolvedGroups.length > 0
                    ? `All clear · ${formatCount(resolvedGroups.length)} resolved`
                    : latest.spamScore >= 50
                      ? `Spam ${latest.spamScore}/100`
                      : 'All clear'}
            </PeriodBadge>
            {brokenGroups.length > 0 && (
              <Button
                variant="secondary"
                size="sm"
                icon={DownloadSimpleIcon}
                type="button"
                onClick={handleExportCsv}
              >
                Export CSV
              </Button>
            )}
            {!readOnly && activeGroups.length > 0 && (
              <button
                className="gsc-sync-button"
                type="button"
                disabled={recheckMutation.isPending}
                onClick={() => recheckMutation.mutate(undefined)}
              >
                <FiRefreshCw
                  className={recheckingUrl === '__all__' ? 'spinning' : ''}
                  aria-hidden="true"
                />
                {recheckingUrl === '__all__' ? 'Checking live' : 'Re-check live'}
              </button>
            )}
            {!readOnly && latest.brokenBacklinks > 0 && onOpenWork && (
              <Button variant="secondary" size="sm" type="button" onClick={() => onOpenWork()}>
                Open Tasks
              </Button>
            )}
          </div>
        }
      >
        {recheckMutation.isError && (
          <div className="gsc-diagnostic" role="alert">
            <strong>Live re-check could not complete</strong>
            <span>
              {recheckMutation.error instanceof Error
                ? recheckMutation.error.message
                : 'Try again in a moment.'}
            </span>
          </div>
        )}

        {recheckNotice && (
          <div className="arcops-authority-notice" role="status">
            <span>{recheckNotice}</span>
          </div>
        )}

        {brokenGroups.length > 0 ? (
          <>
            <div className="arcops-authority-toolbar">
              <ChartViewSwitch<BrokenTargetFilter>
                value={effectiveBrokenFilter}
                options={brokenFilterOptions}
                onChange={setBrokenFilter}
                label="Broken target status filter"
              />
              <span className="arcops-authority-verified-at">
                {latest.brokenTargetsVerifiedAt
                  ? `Last live check: ${formatUtcTimestamp(latest.brokenTargetsVerifiedAt)}`
                  : `Snapshot collected: ${formatUtcTimestamp(latest.fetchedAt)}`}
              </span>
            </div>

            <div className="arcops-authority-broken-list">
              <div className="arcops-authority-broken-head">
                <span>Target URL, referring sources &amp; live HTTP diagnostics</span>
                <span>Status &amp; actions</span>
              </div>
              {visibleBrokenGroups.map((group) => {
                const targetHref = safeExternalHref(group.url);
                const diag = group.diagnostic;
                const redirectSummary = formatRedirectChainSummary(diag);
                const isExpanded = Boolean(expandedSources[group.url]);
                const isRowRechecking = recheckingUrl === group.url || recheckingUrl === '__all__';
                const domainSummary =
                  group.sourceDomains.length <= 2
                    ? group.sourceDomains.map((d) => `${d.domain} (${d.count})`).join(', ')
                    : `${group.sourceDomains
                        .slice(0, 2)
                        .map((d) => `${d.domain} (${d.count})`)
                        .join(', ')} +${formatCount(group.sourceDomains.length - 2)} more domains`;

                return (
                  <div className="arcops-authority-broken-row" key={`${group.state}:${group.url}`}>
                    <div className="arcops-authority-broken-main">
                      <div className="arcops-authority-target-line">
                        {targetHref ? (
                          <a
                            href={targetHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="arcops-authority-target-link"
                            title={group.url}
                          >
                            {group.url}
                          </a>
                        ) : (
                          <span className="arcops-authority-target-link" title={group.url}>
                            {group.url}
                          </span>
                        )}
                        <span className="arcops-authority-source-count">
                          {formatCount(group.sourceCount)}{' '}
                          {group.sourceCount === 1 ? 'referring link' : 'referring links'} from{' '}
                          {domainSummary}
                        </span>
                      </div>

                      <div className="arcops-authority-diag">
                        <div className="arcops-authority-diag-meta">
                          <span>
                            Checked: <strong>{formatUtcTimestamp(diag?.checkedAt ?? null)}</strong>
                          </span>
                          <span>
                            Method: <strong>{diag?.method ?? 'Not probed'}</strong>
                          </span>
                          {diag?.finalUrl && diag.finalUrl !== group.url && (
                            <span title={diag.finalUrl}>
                              Final URL: <code>{diag.finalUrl}</code>
                            </span>
                          )}
                        </div>
                        {redirectSummary && (diag?.redirectChain.length ?? 0) > 0 && (
                          <div className="arcops-authority-diag-chain">
                            <span>Redirect chain:</span>
                            <code>{redirectSummary}</code>
                          </div>
                        )}
                        {(diag?.headers.cfRay ||
                          diag?.headers.xWaf ||
                          diag?.headers.retryAfter ||
                          diag?.headers.server ||
                          diag?.error) && (
                          <div className="arcops-authority-diag-headers">
                            {diag.headers.cfRay && (
                              <span className="arcops-authority-header-pill">
                                CF-Ray: <code>{diag.headers.cfRay}</code>
                              </span>
                            )}
                            {diag.headers.xWaf && (
                              <span className="arcops-authority-header-pill">
                                X-WAF: <code>{diag.headers.xWaf}</code>
                              </span>
                            )}
                            {diag.headers.retryAfter && (
                              <span className="arcops-authority-header-pill">
                                Retry-After: <code>{diag.headers.retryAfter}</code>
                              </span>
                            )}
                            {diag.headers.server && (
                              <span className="arcops-authority-header-pill">
                                Server: <code>{diag.headers.server}</code>
                              </span>
                            )}
                            {diag.error && (
                              <span className="arcops-authority-header-pill is-error">
                                Error: <code>{diag.error}</code>
                              </span>
                            )}
                          </div>
                        )}
                      </div>

                      <div className="arcops-authority-sources">
                        <button
                          type="button"
                          className="arcops-authority-sources-toggle"
                          aria-expanded={isExpanded}
                          onClick={() =>
                            setExpandedSources((prev) => ({
                              ...prev,
                              [group.url]: !prev[group.url],
                            }))
                          }
                        >
                          {isExpanded
                            ? `Hide referring URLs (${formatCount(group.sourceUrls.length)})`
                            : `View referring URLs (${formatCount(group.sourceUrls.length)})`}
                        </button>
                        {isExpanded && (
                          <ul className="arcops-authority-source-list">
                            {group.sourceUrls.map((src) => {
                              const srcHref = safeExternalHref(src);
                              return (
                                <li key={src}>
                                  {srcHref ? (
                                    <a href={srcHref} target="_blank" rel="noopener noreferrer">
                                      {src}
                                    </a>
                                  ) : (
                                    <span>{src}</span>
                                  )}
                                </li>
                              );
                            })}
                          </ul>
                        )}
                      </div>
                    </div>

                    <div className="arcops-authority-broken-actions">
                      <span className={group.state === 'resolved' ? 'chip c-ok' : 'chip c-warn'}>
                        {formatBrokenTargetStatusLabel(group)}
                      </span>
                      <div className="arcops-authority-row-buttons">
                        {!readOnly && (
                          <Button
                            variant="secondary"
                            size="sm"
                            icon={FiRefreshCw}
                            type="button"
                            loading={isRowRechecking}
                            disabled={recheckMutation.isPending}
                            onClick={() => recheckMutation.mutate(group.url)}
                          >
                            {isRowRechecking ? 'Checking' : 'Re-check'}
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          icon={copiedTargetUrl === group.url ? CheckIcon : CopyIcon}
                          type="button"
                          onClick={() => void handleCopyGroupDiagnostics(group)}
                        >
                          {copiedTargetUrl === group.url ? 'Copied' : 'Copy'}
                        </Button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        ) : latest.brokenBacklinks > 0 ? (
          <div className="ranked-list has-header">
            <div className="ranked-head">
              <span>Broken target &amp; referring source</span>
              <span className="ranked-head-values">
                <span>Status</span>
              </span>
            </div>
            <div className="ranked-row">
              <div className="ranked-copy">
                <span className="ranked-label">
                  <span>{formatCount(latest.brokenBacklinks)} broken backlinks reported</span>
                </span>
              </div>
            </div>
          </div>
        ) : (
          <div className="gsc-opportunity-empty">
            <strong>No broken backlinks reported.</strong>
            <span>
              All monitored backlink targets respond normally (spam score {latest.spamScore}/100).
            </span>
          </div>
        )}

        {latest.spamScore >= 50 && (
          <div className="gsc-diagnostic" role="status">
            <strong>Spam score is {latest.spamScore}/100</strong>
            <span>Elevated backlink spam score detected.</span>
          </div>
        )}
      </DashboardPanel>

      <SplitPanel
        title="Backlink footprint"
        description=""
        leftTitle="Top referring domains"
        left={
          <RankedList
            rows={domains.map((domain) => ({
              label: domain.domain,
              value: domain.backlinks ?? 0,
              detail: domain.rank != null ? `Domain rank ${formatCount(domain.rank)}` : undefined,
            }))}
            valueFormatter={(val) => `${formatCount(val)} ${val === 1 ? 'link' : 'links'}`}
            labelHeader="Domain"
            valueLabel="Backlinks"
            empty="No domain details in this snapshot."
          />
        }
        rightTitle="Most-linked pages"
        right={
          <RankedList
            rows={topTargets.map((page) => ({
              label: compactUrl(page.url),
              value: page.referringDomains,
              detail: page.url,
            }))}
            valueFormatter={(val) => `${formatCount(val)} ${val === 1 ? 'domain' : 'domains'}`}
            labelHeader="Target page"
            valueLabel="Ref. domains"
            empty="No linked pages in this snapshot."
          />
        }
      />
    </div>
  );
}
