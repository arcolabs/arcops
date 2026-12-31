import type { BadgeVariant } from '@cloudflare/kumo/components/badge';
import {
  computePortfolioScaleScore,
  parseOverviewSort,
  PORTFOLIO_SORT_MODES,
  sortPortfolioProductsByMode,
  type PortfolioSortMode,
} from '@/lib/portfolio-scale';
import { formatCompactCount, formatCount, formatMoneyCard } from '@/ui/format';
import type {
  EligibleAgentRuntimeDto,
  IssueAgentJobDto,
  OpsIssueDto,
  OpsIssueKind,
  OpsIssueSeverity,
  OpsIssueStatus,
  OpsIssueVerificationMode,
  PortfolioOverviewSummary,
  PortfolioPendingApproval,
  PortfolioProductPulse,
} from '@/ui/query-options';

export { computePortfolioScaleScore, parseOverviewSort, PORTFOLIO_SORT_MODES };
export type { PortfolioSortMode };

export const PORTFOLIO_ISSUE_TABS = ['attention', 'in_progress', 'verifying', 'resolved'] as const;

export type PortfolioIssueTab = (typeof PORTFOLIO_ISSUE_TABS)[number];

export function parseOverviewTab(value: unknown): PortfolioIssueTab | undefined {
  return typeof value === 'string' && PORTFOLIO_ISSUE_TABS.includes(value as PortfolioIssueTab)
    ? (value as PortfolioIssueTab)
    : undefined;
}

export function checklistDismissedStorageKey(siteId: number): string {
  return `arcops:overview-checklist-dismissed:${siteId}`;
}

export function portfolioSortStorageKey(workspaceId: string): string {
  return `arcops:overview-portfolio-sort:${workspaceId}`;
}

export function portfolioSortDescription(mode: PortfolioSortMode): string {
  switch (mode) {
    case 'revenue':
      return 'Sorted by 30-day net revenue and recurring MRR.';
    case 'traffic':
      return 'Sorted by 7-day visitors and 30-day search clicks.';
    case 'attention':
      return 'Sorted by critical issues, open issues, and unread inbox.';
    case 'scale':
    default:
      return 'Ranked by overall scale (revenue, traffic, search, and inbox activity).';
  }
}

export function summarizeProductIssues(
  product: Pick<PortfolioProductPulse, 'open_issues_count' | 'critical_issues_count'>,
): {
  criticalCount: number;
  otherOpenCount: number;
} {
  const criticalCount = Math.max(0, product.critical_issues_count);
  const otherOpenCount = Math.max(0, product.open_issues_count - criticalCount);
  return { criticalCount, otherOpenCount };
}

export function sortPortfolioProducts(
  products: readonly PortfolioProductPulse[],
  mode: PortfolioSortMode = 'scale',
): PortfolioProductPulse[] {
  return sortPortfolioProductsByMode(products, mode);
}

export function filterPendingApprovalsBySite(
  approvals: readonly PortfolioPendingApproval[],
  siteId?: number,
): PortfolioPendingApproval[] {
  if (!siteId || siteId <= 0) return [...approvals];
  return approvals.filter((item) => item.site_id === siteId);
}

/**
 * Filter pending approvals for Overview while ensuring any deep-linked draft
 * (`?approval=<draftId>`) remains visible even if a site filter is active.
 */
export function filterPendingApprovalsForOverview(
  approvals: readonly PortfolioPendingApproval[],
  siteId?: number,
  highlightedDraftId?: number,
): PortfolioPendingApproval[] {
  if (!siteId || siteId <= 0) return [...approvals];
  return approvals.filter(
    (item) =>
      item.site_id === siteId ||
      (highlightedDraftId != null &&
        highlightedDraftId > 0 &&
        item.draft_id === highlightedDraftId),
  );
}

/**
 * Put a deep-linked draft at the front of the list while preserving newest-first order
 * for all remaining pending approvals.
 */
export function orderPendingApprovals(
  approvals: readonly PortfolioPendingApproval[],
  highlightedDraftId?: number,
): PortfolioPendingApproval[] {
  if (!highlightedDraftId || highlightedDraftId <= 0) return [...approvals];
  const idx = approvals.findIndex((item) => item.draft_id === highlightedDraftId);
  if (idx <= 0) return [...approvals];
  const target = approvals[idx]!;
  return [target, ...approvals.slice(0, idx), ...approvals.slice(idx + 1)];
}

export type PortfolioKpiSummary = {
  revenueValue: string;
  revenueSub: string;
  inboxValue: string;
  inboxSub: string;
  issuesValue: string;
  issuesSub: string;
  issuesTone: 'ok' | 'warn' | 'critical';
  trafficLabel: string;
  trafficValue: string;
  trafficSub: string;
  trafficTone: 'ok' | 'muted';
  trafficSection: 'traffic' | 'search';
  agentsValue: string;
  agentsSub: string;
  agentsTone: 'ok' | 'muted';
  agentsPillLabel: string;
};

export function summarizePortfolioKpis(
  summary?: PortfolioOverviewSummary | null,
  products: readonly PortfolioProductPulse[] = [],
): PortfolioKpiSummary {
  const anyPayments = Boolean(
    products.some((p) => p.has_payments) ||
    (summary?.charge_count_30d ?? 0) > 0 ||
    (summary?.net_revenue_30d_cents ?? 0) !== 0 ||
    (summary?.mrr_cents ?? 0) > 0,
  );
  const netRevenueCents = summary?.net_revenue_30d_cents ?? 0;
  const chargeCount = summary?.charge_count_30d ?? 0;
  const mrrCents = summary?.mrr_cents ?? 0;

  const revenueValue = anyPayments ? formatMoneyCard(netRevenueCents) : 'Not connected';
  const revenueSub = anyPayments
    ? `${formatCount(chargeCount)} ${chargeCount === 1 ? 'charge' : 'charges'} · MRR ${formatMoneyCard(mrrCents)}`
    : 'Connect Stripe or OxaPay';

  const openThreads = summary?.open_threads ?? 0;
  const unreadThreads = summary?.unread_threads ?? 0;
  const pendingApprovals = summary?.pending_approvals_count ?? 0;
  const inboxValue =
    pendingApprovals > 0
      ? `${formatCount(pendingApprovals)} ${pendingApprovals === 1 ? 'approval' : 'approvals'}`
      : `${formatCount(openThreads)} open`;
  const inboxSub =
    pendingApprovals > 0
      ? `${formatCount(openThreads)} open · ${formatCount(unreadThreads)} unread`
      : unreadThreads > 0
        ? `${formatCount(unreadThreads)} unread waiting`
        : 'Queue up to date';

  const openIssues = summary?.open_issues_count ?? 0;
  const criticalIssues = summary?.critical_issues_count ?? 0;
  const inProgressIssues = summary?.in_progress_issues_count ?? 0;
  const verifyingIssues = summary?.verifying_issues_count ?? 0;
  const issuesValue = `${formatCount(openIssues)} open`;
  const issuesSub = `${formatCount(criticalIssues)} critical · ${formatCount(inProgressIssues)} active · ${formatCount(verifyingIssues)} verifying`;
  const issuesTone: PortfolioKpiSummary['issuesTone'] =
    criticalIssues > 0 ? 'critical' : openIssues > 0 ? 'warn' : 'ok';

  const onlineRuntimes = summary?.online_runtimes ?? 0;
  const totalRuntimes = summary?.total_runtimes ?? 0;
  const agentsValue = `${formatCount(onlineRuntimes)} online`;
  const agentsSub =
    totalRuntimes > 0
      ? `${formatCount(totalRuntimes)} registered ${totalRuntimes === 1 ? 'daemon' : 'daemons'}`
      : 'Connect a local agent';
  const agentsTone: PortfolioKpiSummary['agentsTone'] = onlineRuntimes > 0 ? 'ok' : 'muted';
  const agentsPillLabel =
    onlineRuntimes > 0
      ? `${formatCount(onlineRuntimes)} ${onlineRuntimes === 1 ? 'agent' : 'agents'} online`
      : totalRuntimes > 0
        ? `0/${formatCount(totalRuntimes)} agents`
        : 'Agents offline';

  let totalVisitors7d = 0;
  let totalPageviews7d = 0;
  let totalGscClicks30d = 0;
  let totalGscImpressions30d = 0;
  let anyTracker = false;
  let anyGsc = false;
  for (const product of products) {
    totalVisitors7d += Math.max(0, product.visitors_7d);
    totalPageviews7d += Math.max(0, product.pageviews_7d);
    totalGscClicks30d += Math.max(0, product.gsc_clicks_30d);
    totalGscImpressions30d += Math.max(0, product.gsc_impressions_30d);
    if (product.has_tracker) anyTracker = true;
    if (product.has_gsc) anyGsc = true;
  }

  const trafficLabel = anyTracker
    ? 'Portfolio 7d Traffic'
    : anyGsc
      ? 'Portfolio 30d Search'
      : 'Portfolio Traffic';
  const trafficValue = anyTracker
    ? `${formatCount(totalVisitors7d)} visitors`
    : anyGsc
      ? `${formatCompactCount(totalGscClicks30d)} clicks`
      : 'Not connected';
  const trafficSub = anyGsc
    ? `${formatCompactCount(totalGscClicks30d)} GSC clicks · ${formatCompactCount(totalGscImpressions30d)} impr (30d)`
    : anyTracker
      ? `${formatCompactCount(totalPageviews7d)} pageviews (7d)`
      : 'Install Tracker or GSC';
  const trafficTone: PortfolioKpiSummary['trafficTone'] = anyTracker || anyGsc ? 'ok' : 'muted';
  const trafficSection: PortfolioKpiSummary['trafficSection'] =
    anyTracker || !anyGsc ? 'traffic' : 'search';

  return {
    revenueValue,
    revenueSub,
    inboxValue,
    inboxSub,
    issuesValue,
    issuesSub,
    issuesTone,
    trafficLabel,
    trafficValue,
    trafficSub,
    trafficTone,
    trafficSection,
    agentsValue,
    agentsSub,
    agentsTone,
    agentsPillLabel,
  };
}

export type SetupStepId = 'analytics_payments' | 'support_channel' | 'fact_sheet' | 'agent_runtime';

export type SingleProductSetupStep = {
  id: SetupStepId;
  title: string;
  complete: boolean;
  detail: string;
};

export function deriveSingleProductSetupSteps(
  product: PortfolioProductPulse,
  opts?: { webWidgetEnabled?: boolean },
): {
  completedCount: number;
  totalCount: number;
  allComplete: boolean;
  steps: SingleProductSetupStep[];
} {
  const analyticsOrPaymentsDone = Boolean(
    product.has_payments || product.has_tracker || product.has_gsc,
  );
  const webWidgetDone = Boolean(opts?.webWidgetEnabled);
  const supportChannels: string[] = [];
  if (product.email_health === 'ok') supportChannels.push('Email');
  if (product.telegram_health === 'ok') supportChannels.push('Telegram');
  if (webWidgetDone) supportChannels.push('Web Widget');
  const supportDone = supportChannels.length > 0;
  const factSheetDone = product.fact_sheet_health !== 'empty';
  const daemonDone = product.daemon_health !== 'unconfigured';

  const steps: SingleProductSetupStep[] = [
    {
      id: 'analytics_payments',
      title: 'Connect traffic or payments',
      complete: analyticsOrPaymentsDone,
      detail: product.has_payments
        ? 'Payments connected'
        : product.has_tracker || product.has_gsc
          ? 'Traffic synced'
          : 'Not connected yet',
    },
    {
      id: 'support_channel',
      title: 'Connect a support channel',
      complete: supportDone,
      detail:
        supportChannels.length > 0
          ? `${supportChannels.join(' + ')} active`
          : 'Using built-in fallback',
    },
    {
      id: 'fact_sheet',
      title: 'Add Product Fact Sheet',
      complete: factSheetDone,
      detail:
        product.fact_sheet_health === 'ok'
          ? 'Fact sheet verified'
          : product.fact_sheet_health === 'stale'
            ? 'Refresh due'
            : 'Empty fact sheet',
    },
    {
      id: 'agent_runtime',
      title: 'Connect local Agent / CLI',
      complete: daemonDone,
      detail:
        product.daemon_health === 'online'
          ? 'Daemon online'
          : product.daemon_health === 'offline'
            ? 'Daemon offline'
            : 'No runtime registered',
    },
  ];

  const completedCount = Math.max(
    product.setup_completed,
    steps.filter((step) => step.complete).length,
  );
  const totalCount = product.setup_total || steps.length;
  return {
    completedCount: Math.min(completedCount, totalCount),
    totalCount,
    allComplete: completedCount >= totalCount,
    steps,
  };
}

export function isSafeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export type ParsedIssueEvidence = {
  metric: string | null;
  threshold: string | null;
  window: string | null;
  observed: string | null;
  provider: string | null;
  detail: string | null;
  urls: Array<{ raw: string; safeHref: string | null }>;
  stalePaths: string[];
  extra: Array<{ key: string; value: string }>;
};

const KNOWN_EVIDENCE_KEYS = new Set([
  'metric',
  'threshold',
  'window',
  'observed',
  'provider',
  'detail',
  'url',
  'urls',
  'stale_paths',
]);

function stringifyEvidenceValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function asOptionalText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = stringifyEvidenceValue(value).trim();
  return text ? text : null;
}

export function parseIssueEvidence(
  evidenceJson: Record<string, unknown> | null | undefined,
): ParsedIssueEvidence {
  const src =
    evidenceJson && typeof evidenceJson === 'object' && !Array.isArray(evidenceJson)
      ? evidenceJson
      : {};

  const rawUrls: string[] = [];
  if (typeof src.url === 'string' && src.url.trim()) {
    rawUrls.push(src.url.trim());
  }
  if (Array.isArray(src.urls)) {
    for (const item of src.urls) {
      if (typeof item === 'string' && item.trim()) rawUrls.push(item.trim());
    }
  }
  const seenUrls = new Set<string>();
  const urls: Array<{ raw: string; safeHref: string | null }> = [];
  for (const raw of rawUrls) {
    if (seenUrls.has(raw)) continue;
    seenUrls.add(raw);
    urls.push({ raw, safeHref: isSafeHttpUrl(raw) });
  }

  const stalePaths = Array.isArray(src.stale_paths)
    ? src.stale_paths
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim())
    : [];

  const extra: Array<{ key: string; value: string }> = [];
  for (const [key, val] of Object.entries(src)) {
    if (KNOWN_EVIDENCE_KEYS.has(key)) continue;
    const text = stringifyEvidenceValue(val).trim();
    if (!text) continue;
    extra.push({ key, value: text });
  }

  return {
    metric: asOptionalText(src.metric),
    threshold: asOptionalText(src.threshold),
    window: asOptionalText(src.window),
    observed: asOptionalText(src.observed),
    provider: asOptionalText(src.provider),
    detail: asOptionalText(src.detail),
    urls,
    stalePaths,
    extra,
  };
}

export function issueSeverityMeta(severity: OpsIssueSeverity): {
  label: string;
  badgeVariant: BadgeVariant;
  tone: 'critical' | 'warning' | 'info';
} {
  switch (severity) {
    case 'critical':
      return { label: 'Critical', badgeVariant: 'error', tone: 'critical' };
    case 'warning':
      return { label: 'Warning', badgeVariant: 'warning', tone: 'warning' };
    case 'info':
      return { label: 'Info', badgeVariant: 'info', tone: 'info' };
  }
}

export function issueStatusMeta(status: OpsIssueStatus): {
  label: string;
  badgeVariant: BadgeVariant;
} {
  switch (status) {
    case 'open':
      return { label: 'Needs attention', badgeVariant: 'error' };
    case 'in_progress':
      return { label: 'In progress', badgeVariant: 'info' };
    case 'verifying':
      return { label: 'Verifying', badgeVariant: 'warning' };
    case 'resolved':
      return { label: 'Resolved', badgeVariant: 'success' };
    case 'dismissed':
      return { label: 'Dismissed', badgeVariant: 'neutral' };
  }
}

export function issueKindLabel(kind: OpsIssueKind | (string & {})): string {
  switch (kind) {
    case 'revenue_anomaly':
      return 'Revenue anomaly';
    case 'gsc_drop':
      return 'Search drop';
    case 'url_probe':
      return 'URL probe';
    case 'fact_sheet_stale':
      return 'Stale Fact Sheet';
    case 'integration_health':
      return 'Integration health';
    case 'support_pattern':
      return 'Support pattern';
    case 'authority_broken_backlink':
      return 'Broken backlink';
    case 'yandex_site_problem':
      return 'Yandex Webmaster';
    case 'manual':
      return 'Manual';
    default: {
      const normalized = String(kind ?? '')
        .trim()
        .replace(/_/g, ' ');
      if (!normalized) return 'Issue';
      return normalized.charAt(0).toUpperCase() + normalized.slice(1);
    }
  }
}

export function isActiveAgentJobStatus(
  status: IssueAgentJobDto['status'] | null | undefined,
): boolean {
  return status === 'queued' || status === 'claimed' || status === 'running';
}

export function canDispatchIssueToRuntime(issue: Pick<OpsIssueDto, 'status'>): boolean {
  return issue.status === 'open' || issue.status === 'in_progress';
}

export function agentJobStatusMeta(status: IssueAgentJobDto['status']): {
  label: string;
  badgeVariant: BadgeVariant;
} {
  switch (status) {
    case 'completed':
      return { label: 'Completed', badgeVariant: 'success' };
    case 'running':
      return { label: 'Running', badgeVariant: 'info' };
    case 'claimed':
      return { label: 'Claimed', badgeVariant: 'info' };
    case 'queued':
      return { label: 'Queued', badgeVariant: 'neutral' };
    case 'failed':
      return { label: 'Failed', badgeVariant: 'error' };
    case 'canceled':
      return { label: 'Canceled', badgeVariant: 'secondary' };
  }
}

export function formatRuntimeSelectorLabel(
  runtime: Pick<EligibleAgentRuntimeDto, 'machine_name' | 'driver'>,
): string {
  return runtime.driver ? `${runtime.machine_name} · ${runtime.driver}` : runtime.machine_name;
}

export function verificationModeLabel(mode: OpsIssueVerificationMode): string {
  switch (mode) {
    case 'instant_probe':
      return 'Instant probe';
    case 'metric_window_7d':
      return '7d metric window';
    case 'manual':
      return 'Manual sign-off';
  }
}

export function canVerifyIssueNow(
  issue: Pick<OpsIssueDto, 'verification_mode' | 'status'>,
): boolean {
  return (
    issue.verification_mode === 'instant_probe' &&
    issue.status !== 'resolved' &&
    issue.status !== 'dismissed'
  );
}

export function canMarkIssueResolved(
  issue: Pick<OpsIssueDto, 'verification_mode' | 'status'>,
): boolean {
  return (
    (issue.status === 'verifying' || issue.verification_mode === 'manual') &&
    issue.status !== 'resolved' &&
    issue.status !== 'dismissed'
  );
}

export function canSnoozeOrDismissIssue(issue: Pick<OpsIssueDto, 'status'>): boolean {
  return issue.status !== 'resolved' && issue.status !== 'dismissed';
}

export function formatRelativeAge(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return '';
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return 'just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(ts).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
