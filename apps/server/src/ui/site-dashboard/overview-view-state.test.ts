import { describe, expect, test } from 'bun:test';

import type {
  OpsIssueDto,
  PortfolioOverviewSummary,
  PortfolioPendingApproval,
  PortfolioProductPulse,
} from '@/ui/query-options';
import { formatCompactCount } from '@/ui/format';
import {
  agentJobStatusMeta,
  canDispatchIssueToRuntime,
  canMarkIssueResolved,
  canSnoozeOrDismissIssue,
  canVerifyIssueNow,
  checklistDismissedStorageKey,
  computePortfolioScaleScore,
  deriveSingleProductSetupSteps,
  filterPendingApprovalsBySite,
  filterPendingApprovalsForOverview,
  formatRelativeAge,
  formatRuntimeSelectorLabel,
  isActiveAgentJobStatus,
  isSafeHttpUrl,
  issueKindLabel,
  issueSeverityMeta,
  issueStatusMeta,
  orderPendingApprovals,
  parseIssueEvidence,
  parseOverviewSort,
  parseOverviewTab,
  portfolioSortDescription,
  portfolioSortStorageKey,
  sortPortfolioProducts,
  summarizePortfolioKpis,
  summarizeProductIssues,
  verificationModeLabel,
} from './overview-view-state';

function makeProduct(overrides: Partial<PortfolioProductPulse> = {}): PortfolioProductPulse {
  return {
    id: 1,
    name: 'ExampleApp',
    domain: 'partner.example.com',
    logo_url: null,
    net_revenue_30d_cents: 120_000,
    gross_revenue_30d_cents: 130_000,
    mrr_cents: 90_000,
    charge_count_30d: 18,
    has_payments: true,
    visitors_7d: 1420,
    pageviews_7d: 3100,
    gsc_clicks_30d: 480,
    gsc_impressions_30d: 12_000,
    has_tracker: true,
    has_gsc: true,
    open_threads: 4,
    unread_threads: 2,
    pending_approvals: 1,
    open_issues_count: 0,
    critical_issues_count: 0,
    warning_issues_count: 0,
    oauth_health: 'ok',
    email_health: 'ok',
    telegram_health: 'ok',
    daemon_health: 'online',
    fact_sheet_health: 'ok',
    setup_completed: 4,
    setup_total: 4,
    auto_draft_enabled: true,
    ...overrides,
  };
}

function makeApproval(overrides: Partial<PortfolioPendingApproval> = {}): PortfolioPendingApproval {
  return {
    draft_id: 10,
    thread_id: 200,
    site_id: 1,
    site_name: 'ExampleApp',
    site_domain: 'partner.example.com',
    site_logo_url: null,
    channel: 'email',
    visibility: 'private',
    subject: 'Refund inquiry',
    customer_label: 'alice@example.com',
    customer_email: 'alice@example.com',
    draft_preview: 'Hi Alice, we have processed your refund...',
    draft_body: 'Hi Alice, we have processed your refund in full.',
    investigation_summary: null,
    latest_inbound_text: 'Please refund order #123.',
    draft_source: 'agent_daemon',
    safety_flags: [],
    created_at: '2026-12-10T10:00:00Z',
    ...overrides,
  };
}

function makeIssue(overrides: Partial<OpsIssueDto> = {}): OpsIssueDto {
  return {
    id: 42,
    issue_uid: 'iss_42',
    site_id: 1,
    site_name: 'ExampleApp',
    site_domain: 'partner.example.com',
    site_logo_url: null,
    kind: 'url_probe',
    severity: 'critical',
    status: 'open',
    fingerprint: 'url_probe:https://partner.example.com/pricing',
    title: 'Pricing page returning HTTP 500',
    summary: 'Probe detected HTTP 500 on /pricing',
    evidence_json: {
      metric: 'http_status',
      threshold: '200',
      window: 'instant',
      observed: '500',
      url: 'https://partner.example.com/pricing',
    },
    verification_mode: 'instant_probe',
    verification_result_json: null,
    claimed_by_type: null,
    claimed_by_label: null,
    claimed_at: null,
    pr_url: null,
    resolution_note: null,
    verifying_since: null,
    verify_after: null,
    snoozed_until: null,
    first_seen_at: '2026-12-10T08:00:00Z',
    last_seen_at: '2026-12-10T10:00:00Z',
    resolved_at: null,
    created_at: '2026-12-10T08:00:00Z',
    updated_at: '2026-12-10T10:00:00Z',
    handoff_prompt: 'Inspect https://partner.example.com/pricing and fix the 500.',
    playbook: null,
    ...overrides,
  };
}

describe('overview-view-state sorting & filtering', () => {
  test('parses overview tab search params cleanly', () => {
    expect(parseOverviewTab('attention')).toBe('attention');
    expect(parseOverviewTab('in_progress')).toBe('in_progress');
    expect(parseOverviewTab('verifying')).toBe('verifying');
    expect(parseOverviewTab('resolved')).toBe('resolved');
    expect(parseOverviewTab('unknown')).toBeUndefined();
    expect(parseOverviewTab(123)).toBeUndefined();
    expect(checklistDismissedStorageKey(7)).toBe('arcops:overview-checklist-dismissed:7');
  });

  test('parses overview sort search params and storage key cleanly', () => {
    expect(parseOverviewSort('scale')).toBe('scale');
    expect(parseOverviewSort('revenue')).toBe('revenue');
    expect(parseOverviewSort('traffic')).toBe('traffic');
    expect(parseOverviewSort('attention')).toBe('attention');
    expect(parseOverviewSort('invalid')).toBeUndefined();
    expect(parseOverviewSort(42)).toBeUndefined();
    expect(portfolioSortStorageKey('ws_1')).toBe('arcops:overview-portfolio-sort:ws_1');
    expect(portfolioSortDescription('scale')).toContain('overall scale');
    expect(portfolioSortDescription('revenue')).toContain('net revenue');
    expect(portfolioSortDescription('traffic')).toContain('7-day visitors');
    expect(portfolioSortDescription('attention')).toContain('critical issues');
  });

  test('sorts portfolio products by composite scale, revenue, traffic, and attention modes', () => {
    const portfolio = [
      makeProduct({
        id: 1,
        name: 'cronpulse',
        net_revenue_30d_cents: 18_567,
        mrr_cents: 9_900,
        charge_count_30d: 6,
        visitors_7d: 1_453,
        gsc_clicks_30d: 6_530,
        gsc_impressions_30d: 114_928,
        open_threads: 5,
        unread_threads: 4,
        pending_approvals: 0,
        critical_issues_count: 1,
        open_issues_count: 1,
      }),
      makeProduct({
        id: 2,
        name: 'ExampleMovie',
        net_revenue_30d_cents: 2_999,
        mrr_cents: 0,
        charge_count_30d: 1,
        visitors_7d: 14,
        gsc_clicks_30d: 0,
        gsc_impressions_30d: 0,
        open_threads: 0,
        unread_threads: 0,
        pending_approvals: 0,
        critical_issues_count: 0,
        open_issues_count: 1,
      }),
      makeProduct({
        id: 3,
        name: 'ClipForge Maker',
        net_revenue_30d_cents: 47_436,
        mrr_cents: 2_997,
        charge_count_30d: 65,
        visitors_7d: 3_903,
        gsc_clicks_30d: 9_877,
        gsc_impressions_30d: 106_264,
        open_threads: 2,
        unread_threads: 2,
        pending_approvals: 0,
        critical_issues_count: 0,
        open_issues_count: 0,
      }),
      makeProduct({
        id: 4,
        name: 'ExampleLoop',
        net_revenue_30d_cents: 2_399,
        mrr_cents: 0,
        charge_count_30d: 2,
        visitors_7d: 172,
        gsc_clicks_30d: 1,
        gsc_impressions_30d: 8,
        open_threads: 4,
        unread_threads: 4,
        pending_approvals: 0,
        critical_issues_count: 0,
        open_issues_count: 0,
      }),
      makeProduct({
        id: 5,
        name: 'ExampleStage',
        net_revenue_30d_cents: 0,
        mrr_cents: 0,
        charge_count_30d: 0,
        visitors_7d: 1,
        gsc_clicks_30d: 1,
        gsc_impressions_30d: 18,
        open_threads: 0,
        unread_threads: 0,
        pending_approvals: 0,
        critical_issues_count: 0,
        open_issues_count: 0,
      }),
      makeProduct({
        id: 6,
        name: 'arcops',
        net_revenue_30d_cents: 0,
        mrr_cents: 0,
        charge_count_30d: 0,
        visitors_7d: 35,
        gsc_clicks_30d: 6,
        gsc_impressions_30d: 425,
        open_threads: 32,
        unread_threads: 32,
        pending_approvals: 0,
        critical_issues_count: 0,
        open_issues_count: 0,
      }),
      makeProduct({
        id: 7,
        name: 'ExampleOrg',
        net_revenue_30d_cents: 0,
        mrr_cents: 0,
        charge_count_30d: 0,
        visitors_7d: 0,
        gsc_clicks_30d: 0,
        gsc_impressions_30d: 0,
        open_threads: 29,
        unread_threads: 29,
        pending_approvals: 0,
        critical_issues_count: 0,
        open_issues_count: 0,
      }),
      makeProduct({
        id: 8,
        name: 'examplemedia',
        net_revenue_30d_cents: 0,
        mrr_cents: 0,
        charge_count_30d: 0,
        visitors_7d: 39,
        gsc_clicks_30d: 0,
        gsc_impressions_30d: 17,
        open_threads: 0,
        unread_threads: 0,
        pending_approvals: 0,
        critical_issues_count: 0,
        open_issues_count: 0,
      }),
    ];

    expect(computePortfolioScaleScore(portfolio[2]!)).toBeGreaterThan(
      computePortfolioScaleScore(portfolio[0]!),
    );
    expect(sortPortfolioProducts(portfolio, 'scale').map((p) => p.name)).toEqual([
      'ClipForge Maker',
      'cronpulse',
      'ExampleLoop',
      'ExampleMovie',
      'arcops',
      'examplemedia',
      'ExampleOrg',
      'ExampleStage',
    ]);
    expect(sortPortfolioProducts(portfolio, 'revenue').map((p) => p.name)).toEqual([
      'ClipForge Maker',
      'cronpulse',
      'ExampleMovie',
      'ExampleLoop',
      'arcops',
      'examplemedia',
      'ExampleOrg',
      'ExampleStage',
    ]);
    expect(sortPortfolioProducts(portfolio, 'traffic').map((p) => p.name)).toEqual([
      'ClipForge Maker',
      'cronpulse',
      'ExampleLoop',
      'examplemedia',
      'arcops',
      'ExampleMovie',
      'ExampleStage',
      'ExampleOrg',
    ]);
    expect(sortPortfolioProducts(portfolio, 'attention').map((p) => p.name)).toEqual([
      'cronpulse',
      'ExampleMovie',
      'arcops',
      'ExampleOrg',
      'ExampleLoop',
      'ClipForge Maker',
      'examplemedia',
      'ExampleStage',
    ]);
  });

  test('deduplicates critical vs other open issue counts and formats compact integers', () => {
    expect(summarizeProductIssues({ open_issues_count: 1, critical_issues_count: 1 })).toEqual({
      criticalCount: 1,
      otherOpenCount: 0,
    });
    expect(summarizeProductIssues({ open_issues_count: 3, critical_issues_count: 1 })).toEqual({
      criticalCount: 1,
      otherOpenCount: 2,
    });
    expect(summarizeProductIssues({ open_issues_count: 0, critical_issues_count: 0 })).toEqual({
      criticalCount: 0,
      otherOpenCount: 0,
    });

    expect(formatCompactCount(0)).toBe('0');
    expect(formatCompactCount(425)).toBe('425');
    expect(formatCompactCount(1_000)).toBe('1k');
    expect(formatCompactCount(1_453)).toBe('1.5k');
    expect(formatCompactCount(6_530)).toBe('6.5k');
    expect(formatCompactCount(99_950)).toBe('100k');
    expect(formatCompactCount(106_264)).toBe('106k');
    expect(formatCompactCount(999_500)).toBe('1M');
    expect(formatCompactCount(1_250_000)).toBe('1.3M');
  });

  test('filters pending approvals by selected site ID', () => {
    const approvals = [
      makeApproval({ draft_id: 1, site_id: 10 }),
      makeApproval({ draft_id: 2, site_id: 20 }),
    ];
    expect(filterPendingApprovalsBySite(approvals)).toHaveLength(2);
    expect(filterPendingApprovalsBySite(approvals, 0)).toHaveLength(2);
    expect(filterPendingApprovalsBySite(approvals, 20).map((a) => a.draft_id)).toEqual([2]);
  });
});

describe('overview-view-state KPIs & single-product setup', () => {
  test('renders disconnected states gracefully when no payments or agents exist', () => {
    const summary: PortfolioOverviewSummary = {
      total_products: 1,
      net_revenue_30d_cents: 0,
      gross_revenue_30d_cents: 0,
      mrr_cents: 0,
      charge_count_30d: 0,
      unread_threads: 0,
      open_threads: 0,
      pending_approvals_count: 0,
      open_issues_count: 0,
      critical_issues_count: 0,
      in_progress_issues_count: 0,
      verifying_issues_count: 0,
      online_runtimes: 0,
      total_runtimes: 0,
    };

    const kpi = summarizePortfolioKpis(summary, [
      makeProduct({
        has_payments: false,
        net_revenue_30d_cents: 0,
        mrr_cents: 0,
        has_tracker: false,
        has_gsc: false,
        visitors_7d: 0,
        pageviews_7d: 0,
        gsc_clicks_30d: 0,
        gsc_impressions_30d: 0,
      }),
    ]);

    expect(kpi.revenueValue).toBe('Not connected');
    expect(kpi.revenueSub).toBe('Connect Stripe or OxaPay');
    expect(kpi.inboxValue).toBe('0 open');
    expect(kpi.inboxSub).toBe('Queue up to date');
    expect(kpi.issuesValue).toBe('0 open');
    expect(kpi.issuesTone).toBe('ok');
    expect(kpi.trafficLabel).toBe('Portfolio Traffic');
    expect(kpi.trafficValue).toBe('Not connected');
    expect(kpi.trafficSub).toBe('Install Tracker or GSC');
    expect(kpi.trafficTone).toBe('muted');
    expect(kpi.trafficSection).toBe('traffic');
    expect(kpi.agentsValue).toBe('0 online');
    expect(kpi.agentsSub).toBe('Connect a local agent');
    expect(kpi.agentsTone).toBe('muted');
    expect(kpi.agentsPillLabel).toBe('Agents offline');
  });

  test('summarizes portfolio revenue, draft approvals, critical issues, and online daemons', () => {
    const summary: PortfolioOverviewSummary = {
      total_products: 3,
      net_revenue_30d_cents: 412_500,
      gross_revenue_30d_cents: 450_000,
      mrr_cents: 185_000,
      charge_count_30d: 27,
      unread_threads: 3,
      open_threads: 7,
      pending_approvals_count: 2,
      open_issues_count: 4,
      critical_issues_count: 1,
      in_progress_issues_count: 2,
      verifying_issues_count: 1,
      online_runtimes: 2,
      total_runtimes: 3,
    };

    const kpi = summarizePortfolioKpis(summary, [makeProduct()]);

    expect(kpi.revenueValue).toBe('$4,125');
    expect(kpi.revenueSub).toBe('27 charges · MRR $1,850');
    expect(kpi.inboxValue).toBe('2 approvals');
    expect(kpi.inboxSub).toBe('7 open · 3 unread');
    expect(kpi.issuesValue).toBe('4 open');
    expect(kpi.issuesSub).toBe('1 critical · 2 active · 1 verifying');
    expect(kpi.issuesTone).toBe('critical');
    expect(kpi.trafficLabel).toBe('Portfolio 7d Traffic');
    expect(kpi.trafficValue).toBe('1,420 visitors');
    expect(kpi.trafficSub).toBe('480 GSC clicks · 12k impr (30d)');
    expect(kpi.trafficTone).toBe('ok');
    expect(kpi.trafficSection).toBe('traffic');

    const gscOnlyKpi = summarizePortfolioKpis(summary, [
      makeProduct({ has_tracker: false, visitors_7d: 0, pageviews_7d: 0, has_gsc: true }),
    ]);
    expect(gscOnlyKpi.trafficLabel).toBe('Portfolio 30d Search');
    expect(gscOnlyKpi.trafficValue).toBe('480 clicks');
    expect(gscOnlyKpi.trafficSection).toBe('search');
    expect(kpi.agentsValue).toBe('2 online');
    expect(kpi.agentsSub).toBe('3 registered daemons');
    expect(kpi.agentsTone).toBe('ok');
    expect(kpi.agentsPillLabel).toBe('2 agents online');
  });

  test('derives single-product setup checklist accurately', () => {
    const setup = deriveSingleProductSetupSteps(
      makeProduct({
        has_payments: false,
        has_tracker: false,
        has_gsc: false,
        email_health: 'unconfigured',
        telegram_health: 'paused',
        fact_sheet_health: 'empty',
        daemon_health: 'unconfigured',
        setup_completed: 0,
        setup_total: 4,
      }),
    );

    expect(setup.completedCount).toBe(0);
    expect(setup.totalCount).toBe(4);
    expect(setup.allComplete).toBe(false);
    expect(setup.steps.every((step) => !step.complete)).toBe(true);
  });

  test('marks support_channel complete when Web Widget is enabled', () => {
    const setup = deriveSingleProductSetupSteps(
      makeProduct({
        email_health: 'unconfigured',
        telegram_health: 'unconfigured',
        setup_completed: 3,
        setup_total: 4,
      }),
      { webWidgetEnabled: true },
    );

    const supportStep = setup.steps.find((step) => step.id === 'support_channel');
    expect(supportStep?.complete).toBe(true);
    expect(supportStep?.detail).toBe('Web Widget active');
    expect(setup.allComplete).toBe(true);
  });
});

describe('overview-view-state issue drawer helpers & safety', () => {
  test('validates safe HTTP/HTTPS URLs and rejects unsafe schemes', () => {
    expect(isSafeHttpUrl('https://github.com/arcolabs/app/pull/12')).toBe(
      'https://github.com/arcolabs/app/pull/12',
    );
    expect(isSafeHttpUrl('http://localhost:8080/health')).toBe('http://localhost:8080/health');
    expect(isSafeHttpUrl('javascript:alert(1)')).toBeNull();
    expect(isSafeHttpUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(isSafeHttpUrl('/relative/path')).toBeNull();
    expect(isSafeHttpUrl('')).toBeNull();
  });

  test('parses structured evidence safely and deduplicates URLs', () => {
    const parsed = parseIssueEvidence({
      metric: 'gsc_clicks_drop_7d_vs_28d',
      threshold: '40%',
      window: '7d vs 28d',
      observed: '-52.1%',
      provider: 'google_gsc',
      detail: 'Clicks dropped across top landing pages',
      url: 'https://partner.example.com/docs',
      urls: [
        'https://partner.example.com/docs',
        'javascript:alert(1)',
        'https://partner.example.com/pricing',
      ],
      stale_paths: ['pricing.md', 'refunds.md'],
      extra_code: 503,
    });

    expect(parsed.metric).toBe('gsc_clicks_drop_7d_vs_28d');
    expect(parsed.threshold).toBe('40%');
    expect(parsed.window).toBe('7d vs 28d');
    expect(parsed.observed).toBe('-52.1%');
    expect(parsed.provider).toBe('google_gsc');
    expect(parsed.detail).toBe('Clicks dropped across top landing pages');
    expect(parsed.urls).toEqual([
      { raw: 'https://partner.example.com/docs', safeHref: 'https://partner.example.com/docs' },
      { raw: 'javascript:alert(1)', safeHref: null },
      {
        raw: 'https://partner.example.com/pricing',
        safeHref: 'https://partner.example.com/pricing',
      },
    ]);
    expect(parsed.stalePaths).toEqual(['pricing.md', 'refunds.md']);
    expect(parsed.extra).toEqual([{ key: 'extra_code', value: '503' }]);
  });

  test('enforces issue action eligibility and labels', () => {
    const instantOpen = makeIssue({ verification_mode: 'instant_probe', status: 'open' });
    expect(canVerifyIssueNow(instantOpen)).toBe(true);
    expect(canMarkIssueResolved(instantOpen)).toBe(false);
    expect(canSnoozeOrDismissIssue(instantOpen)).toBe(true);

    const verifying7d = makeIssue({ verification_mode: 'metric_window_7d', status: 'verifying' });
    expect(canVerifyIssueNow(verifying7d)).toBe(false);
    expect(canMarkIssueResolved(verifying7d)).toBe(true);
    expect(canSnoozeOrDismissIssue(verifying7d)).toBe(true);

    const manualOpen = makeIssue({ verification_mode: 'manual', status: 'open' });
    expect(canVerifyIssueNow(manualOpen)).toBe(false);
    expect(canMarkIssueResolved(manualOpen)).toBe(true);

    const resolved = makeIssue({ verification_mode: 'instant_probe', status: 'resolved' });
    expect(canVerifyIssueNow(resolved)).toBe(false);
    expect(canMarkIssueResolved(resolved)).toBe(false);
    expect(canSnoozeOrDismissIssue(resolved)).toBe(false);

    expect(issueSeverityMeta('critical').badgeVariant).toBe('error');
    expect(issueStatusMeta('verifying').label).toBe('Verifying');
    expect(issueKindLabel('fact_sheet_stale')).toBe('Stale Fact Sheet');
    expect(issueKindLabel('authority_broken_backlink')).toBe('Broken backlink');
    expect(issueKindLabel('future_custom_check')).toBe('Future custom check');
    expect(issueKindLabel('')).toBe('Issue');
    expect(verificationModeLabel('metric_window_7d')).toBe('7d metric window');
  });

  test('orders and filters pending approvals for Overview deep-linking', () => {
    const a1 = makeApproval({ draft_id: 101, site_id: 1 });
    const a2 = makeApproval({ draft_id: 102, site_id: 2 });
    const a3 = makeApproval({ draft_id: 103, site_id: 1 });

    expect(orderPendingApprovals([a1, a2, a3]).map((a) => a.draft_id)).toEqual([101, 102, 103]);
    expect(orderPendingApprovals([a1, a2, a3], 103).map((a) => a.draft_id)).toEqual([
      103, 101, 102,
    ]);
    expect(orderPendingApprovals([a1, a2, a3], 999).map((a) => a.draft_id)).toEqual([
      101, 102, 103,
    ]);

    expect(filterPendingApprovalsForOverview([a1, a2, a3], 1).map((a) => a.draft_id)).toEqual([
      101, 103,
    ]);
    expect(filterPendingApprovalsForOverview([a1, a2, a3], 1, 102).map((a) => a.draft_id)).toEqual([
      101, 102, 103,
    ]);
  });

  test('checks dispatch eligibility, active job polling status, and runtime labels', () => {
    expect(canDispatchIssueToRuntime(makeIssue({ status: 'open' }))).toBe(true);
    expect(canDispatchIssueToRuntime(makeIssue({ status: 'in_progress' }))).toBe(true);
    expect(canDispatchIssueToRuntime(makeIssue({ status: 'verifying' }))).toBe(false);
    expect(canDispatchIssueToRuntime(makeIssue({ status: 'resolved' }))).toBe(false);
    expect(canDispatchIssueToRuntime(makeIssue({ status: 'dismissed' }))).toBe(false);

    expect(isActiveAgentJobStatus('queued')).toBe(true);
    expect(isActiveAgentJobStatus('claimed')).toBe(true);
    expect(isActiveAgentJobStatus('running')).toBe(true);
    expect(isActiveAgentJobStatus('completed')).toBe(false);
    expect(isActiveAgentJobStatus('failed')).toBe(false);
    expect(isActiveAgentJobStatus(null)).toBe(false);

    expect(agentJobStatusMeta('running')).toEqual({ label: 'Running', badgeVariant: 'info' });
    expect(agentJobStatusMeta('completed')).toEqual({
      label: 'Completed',
      badgeVariant: 'success',
    });
    expect(agentJobStatusMeta('failed')).toEqual({ label: 'Failed', badgeVariant: 'error' });

    expect(formatRuntimeSelectorLabel({ machine_name: 'maco', driver: 'claude' })).toBe(
      'maco · claude',
    );
    expect(formatRuntimeSelectorLabel({ machine_name: 'maco', driver: null })).toBe('maco');
  });

  test('formats relative age consistently', () => {
    const now = Date.parse('2026-12-10T12:00:00Z');
    expect(formatRelativeAge('2026-12-10T11:59:30Z', now)).toBe('just now');
    expect(formatRelativeAge('2026-12-10T11:45:00Z', now)).toBe('15m ago');
    expect(formatRelativeAge('2026-12-10T09:00:00Z', now)).toBe('3h ago');
    expect(formatRelativeAge('2026-12-08T12:00:00Z', now)).toBe('2d ago');
  });

  test('maps ops issue kinds including yandex_site_problem', () => {
    expect(issueKindLabel('yandex_site_problem')).toBe('Yandex Webmaster');
    expect(issueKindLabel('authority_broken_backlink')).toBe('Broken backlink');
  });
});
