import { useNavigate } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { LayerCard } from '@cloudflare/kumo/components/layer-card';
import { Select } from '@cloudflare/kumo/components/select';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import {
  ArrowRightIcon,
  CheckCircleIcon,
  CircleIcon,
  ClockIcon,
  PlugsConnectedIcon,
  PlusIcon,
  ProhibitIcon,
  ShieldCheckIcon,
} from '@phosphor-icons/react';

import { DashboardError } from '@/ui/dashboard';
import { formatCompactCount, formatCount, formatMoneyCard, formatMoneyCents } from '@/ui/format';
import {
  siteWebWidgetQueryOptions,
  workspaceIssuesQueryOptions,
  workspacePortfolioOverviewQueryOptions,
  type OpsIssueDto,
  type OpsIssueVerificationResultJson,
  type PortfolioProductPulse,
} from '@/ui/query-options';
import { apiFetch } from '@/ui/query-request';
import { PortfolioMark, SiteMark } from '@/ui/site-mark';
import { useWorkspace } from '@/ui/use-session';
import { useWorkspaceRoute } from '@/ui/workspace-route';
import { ApprovalCardsSection } from './approval-cards-section';
import { IssueTriageDrawer } from './issue-triage-drawer';
import {
  canSnoozeOrDismissIssue,
  canVerifyIssueNow,
  checklistDismissedStorageKey,
  deriveSingleProductSetupSteps,
  filterPendingApprovalsForOverview,
  formatRelativeAge,
  issueKindLabel,
  issueSeverityMeta,
  issueStatusMeta,
  parseOverviewSort,
  PORTFOLIO_SORT_MODES,
  portfolioSortDescription,
  portfolioSortStorageKey,
  sortPortfolioProducts,
  summarizePortfolioKpis,
  summarizeProductIssues,
  type PortfolioIssueTab,
  type PortfolioSortMode,
  type SetupStepId,
} from './overview-view-state';
import './overview-view.css';

function readDismissedChecklist(siteId: number): boolean {
  if (typeof window === 'undefined' || siteId <= 0) return false;
  try {
    return window.localStorage.getItem(checklistDismissedStorageKey(siteId)) === '1';
  } catch {
    return false;
  }
}

function writeDismissedChecklist(siteId: number, dismissed: boolean): void {
  if (typeof window === 'undefined' || siteId <= 0) return;
  try {
    const key = checklistDismissedStorageKey(siteId);
    if (dismissed) window.localStorage.setItem(key, '1');
    else window.localStorage.removeItem(key);
  } catch {
    // Ignore storage quota / privacy-mode errors.
  }
}

function readStoredSort(workspaceId: string): PortfolioSortMode | undefined {
  if (typeof window === 'undefined' || !workspaceId) return undefined;
  try {
    return parseOverviewSort(window.localStorage.getItem(portfolioSortStorageKey(workspaceId)));
  } catch {
    return undefined;
  }
}

function writeStoredSort(workspaceId: string, mode: PortfolioSortMode): void {
  if (typeof window === 'undefined' || !workspaceId) return;
  try {
    const key = portfolioSortStorageKey(workspaceId);
    if (mode === 'scale') window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, mode);
  } catch {
    // Ignore storage quota / privacy-mode errors.
  }
}

const SORT_MODE_LABELS: Record<PortfolioSortMode, string> = {
  scale: 'Scale',
  revenue: 'Revenue',
  traffic: 'Traffic',
  attention: 'Attention',
};

function dotToneForOAuth(
  health: PortfolioProductPulse['oauth_health'],
): 'ready' | 'error' | 'muted' {
  if (health === 'ok') return 'ready';
  if (health === 'error') return 'error';
  return 'muted';
}

function dotToneForDaemon(
  health: PortfolioProductPulse['daemon_health'],
): 'ready' | 'warn' | 'muted' {
  if (health === 'online') return 'ready';
  if (health === 'offline') return 'warn';
  return 'muted';
}

function dotToneForFactSheet(
  health: PortfolioProductPulse['fact_sheet_health'],
): 'ready' | 'warn' | 'muted' {
  if (health === 'ok') return 'ready';
  if (health === 'stale') return 'warn';
  return 'muted';
}

export function OverviewView({
  workspaceId,
  workspaceSlug: workspaceSlugProp,
  siteId: initialSiteId,
  tab: controlledTab,
  sort: controlledSort,
  siteFilter: controlledSiteFilter,
  selectedIssueId: controlledIssueId,
  selectedApprovalDraftId,
  onTabChange,
  onSortChange,
  onSiteFilterChange,
  onSelectIssue,
  onSelectApproval,
}: {
  workspaceId: string;
  workspaceSlug?: string;
  siteId?: number;
  tab?: PortfolioIssueTab;
  sort?: PortfolioSortMode;
  siteFilter?: number;
  selectedIssueId?: number;
  selectedApprovalDraftId?: number;
  onTabChange?: (nextTab: PortfolioIssueTab) => void;
  onSortChange?: (nextSort: PortfolioSortMode) => void;
  onSiteFilterChange?: (nextSiteId: number | undefined) => void;
  onSelectIssue?: (nextIssueId: number | undefined) => void;
  onSelectApproval?: (nextDraftId: number | undefined) => void;
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const route = useWorkspaceRoute();
  const workspace = useWorkspace(true);
  const approvalsSectionRef = useRef<HTMLDivElement>(null);
  const actionQueueRef = useRef<HTMLDivElement>(null);
  const pulseSectionRef = useRef<HTMLDivElement>(null);
  const [queueFeedback, setQueueFeedback] = useState<{
    tone: 'info' | 'error';
    text: string;
  } | null>(null);
  const [busyByIssueId, setBusyByIssueId] = useState<
    Record<number, 'verify' | 'snooze' | 'dismiss'>
  >({});

  const workspaceSlug = workspaceSlugProp ?? route.slug ?? '';
  const workspaceName =
    workspace.status === 'ready' ? workspace.workspace.name : 'Workspace Overview';

  const [uncontrolledTab, setUncontrolledTab] = useState<PortfolioIssueTab>('attention');
  const [localSort, setLocalSort] = useState<PortfolioSortMode>(
    () => readStoredSort(workspaceId) ?? 'scale',
  );
  useEffect(() => {
    setLocalSort(readStoredSort(workspaceId) ?? 'scale');
  }, [workspaceId]);

  const [uncontrolledSiteFilter, setUncontrolledSiteFilter] = useState<number | undefined>(
    initialSiteId && initialSiteId > 0 ? initialSiteId : undefined,
  );
  const [uncontrolledIssueId, setUncontrolledIssueId] = useState<number | undefined>(undefined);

  const activeTab: PortfolioIssueTab = controlledTab ?? uncontrolledTab;
  const activeSort: PortfolioSortMode = controlledSort ?? localSort;
  const activeSiteFilter =
    onSiteFilterChange !== undefined ? controlledSiteFilter : uncontrolledSiteFilter;
  const activeIssueId = onSelectIssue !== undefined ? controlledIssueId : uncontrolledIssueId;

  const setActiveTab = (nextTab: PortfolioIssueTab) => {
    if (onTabChange) onTabChange(nextTab);
    else setUncontrolledTab(nextTab);
  };

  const setSortMode = (nextSort: PortfolioSortMode) => {
    writeStoredSort(workspaceId, nextSort);
    setLocalSort(nextSort);
    onSortChange?.(nextSort);
  };

  const setActiveSiteFilter = (nextSiteId: number | undefined) => {
    if (onSiteFilterChange) onSiteFilterChange(nextSiteId);
    else setUncontrolledSiteFilter(nextSiteId);
  };

  const setActiveIssueId = (nextIssueId: number | undefined) => {
    if (onSelectIssue) onSelectIssue(nextIssueId);
    else setUncontrolledIssueId(nextIssueId);
  };

  const portfolioQuery = useQuery({
    ...workspacePortfolioOverviewQueryOptions(workspaceId),
    enabled: Boolean(workspaceId),
    retry: false,
  });

  const issuesQuery = useQuery({
    ...workspaceIssuesQueryOptions(workspaceId, {
      status: activeTab,
      ...(activeSiteFilter && activeSiteFilter > 0 ? { site: activeSiteFilter } : {}),
    }),
    enabled: Boolean(workspaceId),
    retry: false,
  });

  const sortedProducts = useMemo(
    () => sortPortfolioProducts(portfolioQuery.data?.products ?? [], activeSort),
    [portfolioQuery.data?.products, activeSort],
  );

  const maxRevCents = useMemo(
    () => Math.max(0, ...sortedProducts.map((p) => Math.max(p.net_revenue_30d_cents, p.mrr_cents))),
    [sortedProducts],
  );
  const maxVisitors7d = useMemo(
    () => Math.max(0, ...sortedProducts.map((p) => (p.has_tracker ? p.visitors_7d : 0))),
    [sortedProducts],
  );
  const maxGscClicks30d = useMemo(
    () => Math.max(0, ...sortedProducts.map((p) => (p.has_gsc ? p.gsc_clicks_30d : 0))),
    [sortedProducts],
  );

  const singleProduct = sortedProducts.length === 1 ? sortedProducts[0] : null;
  const singleProductId = singleProduct?.id ?? 0;

  const [dismissedChecklist, setDismissedChecklist] = useState<boolean>(() =>
    readDismissedChecklist(singleProductId),
  );
  useEffect(() => {
    setDismissedChecklist(readDismissedChecklist(singleProductId));
  }, [singleProductId]);

  const filteredApprovals = useMemo(
    () =>
      filterPendingApprovalsForOverview(
        portfolioQuery.data?.pending_approvals ?? [],
        activeSiteFilter,
        selectedApprovalDraftId,
      ),
    [portfolioQuery.data?.pending_approvals, activeSiteFilter, selectedApprovalDraftId],
  );

  const issues = useMemo(() => issuesQuery.data?.issues ?? [], [issuesQuery.data?.issues]);
  const counts = issuesQuery.data?.counts ?? {
    attention: portfolioQuery.data?.summary.open_issues_count ?? 0,
    in_progress: portfolioQuery.data?.summary.in_progress_issues_count ?? 0,
    verifying: portfolioQuery.data?.summary.verifying_issues_count ?? 0,
    resolved: 0,
  };

  const attentionCount = counts.attention;

  const invalidateQueueQueries = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'issues'] }),
      queryClient.invalidateQueries({
        queryKey: ['workspace', workspaceId, 'portfolio-overview'],
      }),
    ]);
  };

  useEffect(() => {
    if (!queueFeedback || queueFeedback.tone === 'error') return undefined;
    const timer = window.setTimeout(() => setQueueFeedback(null), 5_000);
    return () => window.clearTimeout(timer);
  }, [queueFeedback]);

  const setIssueBusy = (issueId: number, kind?: 'verify' | 'snooze' | 'dismiss') => {
    setBusyByIssueId((prev) => {
      if (kind) return { ...prev, [issueId]: kind };
      const next = { ...prev };
      delete next[issueId];
      return next;
    });
  };

  const inlineVerifyMutation = useMutation({
    mutationFn: (issueId: number) =>
      apiFetch<{
        passed: boolean | null;
        issue: OpsIssueDto;
        verification_result: OpsIssueVerificationResultJson;
      }>(`/api/workspace/issues/${issueId}/verify`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    onMutate: (issueId) => {
      setQueueFeedback(null);
      setIssueBusy(issueId, 'verify');
    },
    onSuccess: async (result) => {
      setQueueFeedback({
        tone: 'info',
        text:
          result.passed === true
            ? `Verified & resolved #${result.issue.id}.`
            : result.verification_result?.detail ||
              `Verification probe completed for #${result.issue.id}.`,
      });
      await invalidateQueueQueries();
    },
    onError: (err) => {
      setQueueFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Verification failed.',
      });
    },
    onSettled: (_data, _err, issueId) => setIssueBusy(issueId),
  });

  const inlineDismissMutation = useMutation({
    mutationFn: ({ issueId, snoozeHours }: { issueId: number; snoozeHours?: number }) =>
      apiFetch<{ issue: OpsIssueDto }>(`/api/workspace/issues/${issueId}/dismiss`, {
        method: 'POST',
        body: JSON.stringify(snoozeHours ? { snooze_hours: snoozeHours } : {}),
      }),
    onMutate: ({ issueId, snoozeHours }) => {
      setQueueFeedback(null);
      setIssueBusy(issueId, snoozeHours ? 'snooze' : 'dismiss');
    },
    onSuccess: async (_res, vars) => {
      setQueueFeedback({
        tone: 'info',
        text: vars.snoozeHours
          ? `Snoozed issue #${vars.issueId} for ${vars.snoozeHours}h.`
          : `Dismissed issue #${vars.issueId}.`,
      });
      await invalidateQueueQueries();
    },
    onError: (err) => {
      setQueueFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Action failed.',
      });
    },
    onSettled: (_data, _err, vars) => setIssueBusy(vars.issueId),
  });

  const kpis = summarizePortfolioKpis(portfolioQuery.data?.summary, sortedProducts);

  const singleWebWidgetQuery = useQuery({
    ...siteWebWidgetQueryOptions(workspaceId, singleProduct?.id ?? 0),
    enabled: Boolean(workspaceId && singleProduct && singleProduct.id > 0),
    retry: false,
  });
  const singleWebWidgetEnabled = Boolean(singleWebWidgetQuery.data?.widget?.enabled);

  const singleSetup = useMemo(
    () =>
      singleProduct
        ? deriveSingleProductSetupSteps(singleProduct, {
            webWidgetEnabled: singleWebWidgetEnabled,
          })
        : null,
    [singleProduct, singleWebWidgetEnabled],
  );

  const selectedIssueObj: OpsIssueDto | null = useMemo(() => {
    if (!activeIssueId || activeIssueId <= 0) return null;
    return issues.find((item) => item.id === activeIssueId) ?? null;
  }, [activeIssueId, issues]);

  const goProductsCreate = () => {
    void navigate({
      to: '/w/$workspaceSlug/products',
      params: { workspaceSlug },
      search: { create: '1' } as never,
    });
  };

  const goAnalytics = (targetSiteId?: number, section?: 'revenue' | 'traffic' | 'search') => {
    void navigate({
      to: '/w/$workspaceSlug/analytics',
      params: { workspaceSlug },
      search: {
        ...(targetSiteId && targetSiteId > 0 ? { site: targetSiteId } : {}),
        ...(section ? { section } : {}),
      } as never,
    });
  };

  const goInbox = (targetSiteId?: number, mailThread?: number, draftId?: number) => {
    void navigate({
      to: '/w/$workspaceSlug/inbox',
      params: { workspaceSlug },
      search: {
        ...(targetSiteId && targetSiteId > 0 ? { site: targetSiteId } : {}),
        ...(mailThread && mailThread > 0 ? { mailThread } : {}),
        ...(draftId && draftId > 0 ? { draft: draftId } : {}),
      } as never,
    });
  };

  const goAgents = () => {
    void navigate({
      to: '/w/$workspaceSlug/agents',
      params: { workspaceSlug },
    });
  };

  const goFactSheet = (targetSiteId: number) => {
    void navigate({
      to: '/w/$workspaceSlug/sites/$id/$view',
      params: { workspaceSlug, id: String(targetSiteId), view: 'context' },
    });
  };

  const renderChecklistActions = (stepId: SetupStepId, productId: number) => {
    switch (stepId) {
      case 'analytics_payments':
        return (
          <div className="arcops-overview-step-actions">
            <button
              type="button"
              className="arcops-overview-link-btn"
              onClick={() => route.onOpenConnectAppsModal?.('arcops_tracker', productId)}
            >
              Tracker
            </button>
            <button
              type="button"
              className="arcops-overview-link-btn"
              onClick={() => route.onOpenConnectAppsModal?.('stripe', productId)}
            >
              Stripe
            </button>
          </div>
        );
      case 'support_channel':
        return (
          <div className="arcops-overview-step-actions">
            <button
              type="button"
              className="arcops-overview-link-btn"
              onClick={() => route.onOpenConnectAppsModal?.('telegram', productId)}
            >
              Telegram
            </button>
            <button
              type="button"
              className="arcops-overview-link-btn"
              onClick={() => route.onOpenConnectAppsModal?.('discord', productId)}
            >
              Discord
            </button>
            <button
              type="button"
              className="arcops-overview-link-btn"
              onClick={() => route.onOpenConnectAppsModal?.('web-widget', productId)}
            >
              Web Widget
            </button>
            <button
              type="button"
              className="arcops-overview-link-btn"
              onClick={() => route.onOpenConnectAppsModal?.('cloudflare_email', productId)}
            >
              Email
            </button>
          </div>
        );
      case 'fact_sheet':
        return (
          <button
            type="button"
            className="arcops-overview-link-btn"
            onClick={() => goFactSheet(productId)}
          >
            Open Fact Sheet
          </button>
        );
      case 'agent_runtime':
        return (
          <button type="button" className="arcops-overview-link-btn" onClick={goAgents}>
            Connect Agent
          </button>
        );
    }
  };

  if (portfolioQuery.isPending && !portfolioQuery.data) {
    return (
      <div className="arcops-overview-shell">
        <div className="arcops-overview-container">
          <div className="arcops-overview-panel">
            <div className="arcops-overview-panel-empty">
              <strong>Loading Portfolio Command Center…</strong>
              <span>Aggregating products, Inbox approvals, and Ops Issues.</span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (portfolioQuery.isError && !portfolioQuery.data) {
    return (
      <div className="arcops-overview-shell">
        <div className="arcops-overview-container">
          <div className="arcops-overview-panel">
            <div className="arcops-overview-panel-empty">
              <DashboardError
                title="Portfolio Command Center is unavailable"
                error={portfolioQuery.error}
                onRetry={() => void portfolioQuery.refetch()}
              />
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (sortedProducts.length === 0) {
    return (
      <div className="arcops-overview-shell">
        <div className="arcops-overview-container">
          <div className="arcops-overview-panel">
            <div className="arcops-overview-panel-empty">
              <strong>Create your first product to get started</strong>
              <span>
                Add a product domain to configure Email, Telegram Support Bot, analytics, and your
                local coding agent runtime.
              </span>
              <Button
                variant="primary"
                icon={ArrowRightIcon}
                type="button"
                onClick={goProductsCreate}
              >
                Open Products
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const showSingleProductSetup = Boolean(
    singleProduct && singleSetup && !singleSetup.allComplete && !dismissedChecklist,
  );

  const siteFilterItems = [
    { value: 'all', label: 'All products' },
    ...sortedProducts.map((product) => ({
      value: String(product.id),
      label: `${product.name} · ${product.domain}`,
    })),
  ];

  const queueTabs = [
    {
      value: 'attention',
      label: (
        <span className="arcops-overview-tab-label">
          <span>Needs Attention</span>
          <span className="arcops-overview-tab-count">{formatCount(attentionCount)}</span>
        </span>
      ),
    },
    {
      value: 'in_progress',
      label: (
        <span className="arcops-overview-tab-label">
          <span>In Progress</span>
          <span className="arcops-overview-tab-count">{formatCount(counts.in_progress)}</span>
        </span>
      ),
    },
    {
      value: 'verifying',
      label: (
        <span className="arcops-overview-tab-label">
          <span>Verifying</span>
          <span className="arcops-overview-tab-count">{formatCount(counts.verifying)}</span>
        </span>
      ),
    },
    {
      value: 'resolved',
      label: (
        <span className="arcops-overview-tab-label">
          <span>Resolved</span>
          <span className="arcops-overview-tab-count">{formatCount(counts.resolved)}</span>
        </span>
      ),
    },
  ];

  return (
    <div className="arcops-overview-shell">
      <div className="arcops-overview-container">
        {/* Header */}
        <header className="arcops-overview-header">
          <div className="arcops-overview-product">
            <PortfolioMark size="medium" />
            <div className="arcops-overview-product-meta">
              <h1 className="arcops-overview-title">{workspaceName}</h1>
              <p className="arcops-overview-subtitle">
                Portfolio Command Center · {formatCount(sortedProducts.length)}{' '}
                {sortedProducts.length === 1 ? 'active product' : 'active products'}
              </p>
            </div>
          </div>

          <div className="arcops-overview-actions">
            {singleProduct && singleSetup && !singleSetup.allComplete && dismissedChecklist && (
              <button
                type="button"
                className="arcops-overview-setup-pill"
                onClick={() => {
                  setDismissedChecklist(false);
                  writeDismissedChecklist(singleProduct.id, false);
                }}
              >
                Setup {singleSetup.completedCount}/{singleSetup.totalCount}
              </button>
            )}
            <button
              type="button"
              className="arcops-overview-agent-pill"
              title={kpis.agentsSub}
              onClick={goAgents}
            >
              <span
                className="arcops-overview-health-dot"
                data-tone={kpis.agentsTone === 'ok' ? 'ready' : 'muted'}
                aria-hidden="true"
              />
              <span>{kpis.agentsPillLabel}</span>
            </button>
            <Button
              variant="secondary"
              icon={PlugsConnectedIcon}
              type="button"
              onClick={() => route.onOpenConnectAppsModal?.(undefined, activeSiteFilter)}
            >
              Connect Apps
            </Button>
            <Button variant="primary" icon={PlusIcon} type="button" onClick={goProductsCreate}>
              Add Product
            </Button>
          </div>
        </header>

        {/* 4-Card KPI Strip */}
        <section className="arcops-overview-kpi-grid" aria-label="Portfolio key metrics">
          <button
            type="button"
            className="arcops-overview-kpi-card"
            onClick={() => {
              if (singleProduct) goAnalytics(singleProduct.id, 'revenue');
              else pulseSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }}
          >
            <div className="arcops-overview-kpi-label">
              <span>Portfolio 30d Revenue</span>
              <ArrowRightIcon size={12} aria-hidden="true" />
            </div>
            <div className="arcops-overview-kpi-value">{kpis.revenueValue}</div>
            <div className="arcops-overview-kpi-sub">{kpis.revenueSub}</div>
          </button>

          <button
            type="button"
            className="arcops-overview-kpi-card"
            onClick={() => {
              if (filteredApprovals.length > 0 && approvalsSectionRef.current) {
                approvalsSectionRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
              } else {
                goInbox(activeSiteFilter);
              }
            }}
          >
            <div className="arcops-overview-kpi-label">
              <span>Inbox &amp; Approvals</span>
              <ArrowRightIcon size={12} aria-hidden="true" />
            </div>
            <div className="arcops-overview-kpi-value">{kpis.inboxValue}</div>
            <div className="arcops-overview-kpi-sub">{kpis.inboxSub}</div>
          </button>

          <button
            type="button"
            className="arcops-overview-kpi-card"
            onClick={() => {
              setActiveTab('attention');
              actionQueueRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }}
          >
            <div className="arcops-overview-kpi-label">
              <span>Open Ops Issues</span>
              <ArrowRightIcon size={12} aria-hidden="true" />
            </div>
            <div className="arcops-overview-kpi-value" data-tone={kpis.issuesTone}>
              {kpis.issuesValue}
            </div>
            <div className="arcops-overview-kpi-sub">{kpis.issuesSub}</div>
          </button>

          <button
            type="button"
            className="arcops-overview-kpi-card"
            onClick={() => {
              if (singleProduct) goAnalytics(singleProduct.id, kpis.trafficSection);
              else {
                setSortMode('traffic');
                pulseSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
              }
            }}
          >
            <div className="arcops-overview-kpi-label">
              <span>{kpis.trafficLabel}</span>
              <ArrowRightIcon size={12} aria-hidden="true" />
            </div>
            <div className="arcops-overview-kpi-value" data-tone={kpis.trafficTone}>
              {kpis.trafficValue}
            </div>
            <div className="arcops-overview-kpi-sub">{kpis.trafficSub}</div>
          </button>
        </section>

        {/* Single-product incomplete setup banner */}
        {showSingleProductSetup && singleProduct && singleSetup && (
          <section className="arcops-overview-checklist-card" aria-label="Product setup checklist">
            <div className="arcops-overview-checklist-head">
              <div>
                <h2 className="arcops-overview-checklist-title">
                  Finish setting up {singleProduct.name} ({singleSetup.completedCount}/
                  {singleSetup.totalCount})
                </h2>
                <p className="arcops-overview-checklist-desc">
                  Connect live signals and support channels so Email, Telegram, and local agents
                  operate from verified product truth.
                </p>
              </div>
              <button
                type="button"
                className="arcops-overview-checklist-dismiss"
                onClick={() => {
                  setDismissedChecklist(true);
                  writeDismissedChecklist(singleProduct.id, true);
                }}
              >
                Dismiss
              </button>
            </div>

            <div className="arcops-overview-checklist-grid">
              {singleSetup.steps.map((step) => (
                <div
                  key={step.id}
                  className="arcops-overview-step"
                  data-complete={step.complete ? 'true' : 'false'}
                >
                  <div className="arcops-overview-step-top">
                    <span className="arcops-overview-step-icon" aria-hidden="true">
                      {step.complete ? (
                        <CheckCircleIcon size={16} weight="fill" />
                      ) : (
                        <CircleIcon size={16} />
                      )}
                    </span>
                    <span className="arcops-overview-step-name">{step.title}</span>
                  </div>
                  <div className="arcops-overview-step-foot">
                    <span className="arcops-overview-step-status">{step.detail}</span>
                    {renderChecklistActions(step.id, singleProduct.id)}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Pending Approvals Decision Cards (auto-hidden when 0 pending) */}
        <ApprovalCardsSection
          sectionRef={approvalsSectionRef}
          workspaceId={workspaceId}
          approvals={filteredApprovals}
          selectedApprovalDraftId={selectedApprovalDraftId}
          onOpenInbox={(targetSiteId, threadId, draftId) =>
            goInbox(targetSiteId, threadId, draftId)
          }
          onClearSelectedApproval={() => onSelectApproval?.(undefined)}
        />

        {/* Upper Band — Action Queue */}
        <LayerCard
          ref={actionQueueRef}
          id="action-queue"
          className="arcops-overview-panel"
          render={<section aria-label="Action Queue" />}
        >
          <div className="arcops-overview-queue-head">
            <div className="arcops-overview-queue-title-wrap">
              <h2 className="arcops-overview-panel-title">Action Queue</h2>
              <Tabs
                variant="segmented"
                size="sm"
                value={activeTab}
                tabs={queueTabs}
                onValueChange={(nextValue) => setActiveTab(nextValue as PortfolioIssueTab)}
              />
            </div>

            <div className="arcops-overview-site-filter">
              <Select<string>
                aria-label="Filter by product"
                value={activeSiteFilter ? String(activeSiteFilter) : 'all'}
                items={siteFilterItems}
                onValueChange={(nextValue) => {
                  if (!nextValue || nextValue === 'all') {
                    setActiveSiteFilter(undefined);
                  } else {
                    const parsed = Number(nextValue);
                    setActiveSiteFilter(
                      Number.isInteger(parsed) && parsed > 0 ? parsed : undefined,
                    );
                  }
                }}
              />
            </div>
          </div>

          {queueFeedback && (
            <div
              className={
                queueFeedback.tone === 'error'
                  ? 'arcops-overview-queue-feedback is-error'
                  : 'arcops-overview-queue-feedback'
              }
              role={queueFeedback.tone === 'error' ? 'alert' : 'status'}
            >
              <span>{queueFeedback.text}</span>
              <button
                type="button"
                className="arcops-approval-inline-toggle"
                onClick={() => setQueueFeedback(null)}
              >
                Dismiss
              </button>
            </div>
          )}

          {issuesQuery.isPending && !issuesQuery.data ? (
            <div className="arcops-overview-queue-healthy">Loading Action Queue…</div>
          ) : issuesQuery.isError && !issuesQuery.data ? (
            <div className="arcops-overview-panel-empty">
              <DashboardError
                title="Could not load Ops Issues"
                error={issuesQuery.error}
                onRetry={() => void issuesQuery.refetch()}
              />
            </div>
          ) : activeTab === 'attention' && issues.length === 0 ? (
            <div className="arcops-overview-queue-healthy">
              <CheckCircleIcon size={16} weight="fill" aria-hidden="true" />
              <span>All clear — no open Ops Issues right now.</span>
            </div>
          ) : activeTab !== 'attention' && issues.length === 0 ? (
            <div className="arcops-overview-queue-healthy">
              <span>
                {activeTab === 'in_progress'
                  ? 'No Ops Issues currently claimed in progress.'
                  : activeTab === 'verifying'
                    ? 'No Ops Issues awaiting verification.'
                    : 'No resolved Ops Issues yet.'}
              </span>
            </div>
          ) : (
            <div className="arcops-overview-list">
              {issues.map((issue) => {
                const severity = issueSeverityMeta(issue.severity);
                const status = issueStatusMeta(issue.status);
                const rowActionKind = busyByIssueId[issue.id];
                const rowBusy = Boolean(rowActionKind);
                const showVerify = canVerifyIssueNow(issue);
                const showSnoozeDismiss = issue.status === 'open' && canSnoozeOrDismissIssue(issue);
                return (
                  <div
                    key={`issue-${issue.id}`}
                    role="button"
                    tabIndex={0}
                    className="arcops-overview-queue-row"
                    onClick={() => setActiveIssueId(issue.id)}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget) return;
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        setActiveIssueId(issue.id);
                      }
                    }}
                  >
                    <div className="arcops-overview-queue-row-main">
                      <div className="arcops-overview-queue-row-top">
                        <SiteMark
                          name={issue.site_name}
                          domain={issue.site_domain}
                          logoUrl={issue.site_logo_url}
                          size="small"
                        />
                        <span className="arcops-overview-queue-row-title">{issue.title}</span>
                        <Badge variant={severity.badgeVariant}>{severity.label}</Badge>
                        {issue.status !== 'open' && (
                          <Badge variant={status.badgeVariant}>{status.label}</Badge>
                        )}
                        <span className="arcops-overview-badge">{issueKindLabel(issue.kind)}</span>
                        {issue.claimed_by_label && (
                          <span className="arcops-overview-badge">
                            Claimed: {issue.claimed_by_label}
                          </span>
                        )}
                      </div>
                      <div className="arcops-overview-queue-row-snippet">
                        {issue.site_name} ({issue.site_domain}) — {issue.summary}
                      </div>
                    </div>

                    <div
                      className="arcops-overview-queue-row-side"
                      onClick={(event) => event.stopPropagation()}
                    >
                      {(showVerify || showSnoozeDismiss) && (
                        <div className="arcops-overview-queue-row-actions">
                          {showVerify && (
                            <Button
                              variant="secondary"
                              size="sm"
                              icon={ShieldCheckIcon}
                              type="button"
                              loading={rowActionKind === 'verify'}
                              disabled={rowBusy}
                              onClick={() => inlineVerifyMutation.mutate(issue.id)}
                            >
                              Verify
                            </Button>
                          )}
                          {showSnoozeDismiss && (
                            <>
                              <Button
                                variant="ghost"
                                size="sm"
                                icon={ClockIcon}
                                type="button"
                                loading={rowActionKind === 'snooze'}
                                disabled={rowBusy}
                                onClick={() =>
                                  inlineDismissMutation.mutate({
                                    issueId: issue.id,
                                    snoozeHours: 24,
                                  })
                                }
                              >
                                Snooze 24h
                              </Button>
                              <Button
                                variant="ghost"
                                size="sm"
                                icon={ProhibitIcon}
                                type="button"
                                loading={rowActionKind === 'dismiss'}
                                disabled={rowBusy}
                                onClick={() => inlineDismissMutation.mutate({ issueId: issue.id })}
                              >
                                Dismiss
                              </Button>
                            </>
                          )}
                        </div>
                      )}
                      <span className="arcops-overview-thread-time">
                        {formatRelativeAge(issue.last_seen_at || issue.created_at)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </LayerCard>

        {/* Lower Band — Portfolio Pulse Table */}
        <LayerCard
          ref={pulseSectionRef}
          id="portfolio-pulse"
          className="arcops-overview-panel"
          render={<section aria-label="Portfolio Pulse" />}
        >
          <div className="arcops-overview-panel-head">
            <div>
              <h2 className="arcops-overview-panel-title">Portfolio Pulse</h2>
              <p className="arcops-overview-panel-desc">{portfolioSortDescription(activeSort)}</p>
            </div>
            <div className="arcops-overview-pulse-controls">
              <div
                className="arcops-overview-sort-group"
                role="group"
                aria-label="Sort products by"
              >
                {PORTFOLIO_SORT_MODES.map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className="arcops-overview-sort-btn"
                    data-active={activeSort === mode ? 'true' : undefined}
                    aria-pressed={activeSort === mode}
                    onClick={() => setSortMode(mode)}
                  >
                    {SORT_MODE_LABELS[mode]}
                  </button>
                ))}
              </div>
              <Badge variant="neutral">
                {formatCount(sortedProducts.length)}{' '}
                {sortedProducts.length === 1 ? 'product' : 'products'}
              </Badge>
            </div>
          </div>

          <div className="arcops-overview-table-wrap">
            <Table aria-label="Portfolio Pulse">
              <Table.Header>
                <Table.Row>
                  <Table.Head>Product</Table.Head>
                  <Table.Head>
                    <button
                      type="button"
                      className="arcops-overview-th-sort"
                      data-active={activeSort === 'revenue' ? 'true' : undefined}
                      onClick={() => setSortMode('revenue')}
                    >
                      30d Revenue
                    </button>
                  </Table.Head>
                  <Table.Head>
                    <button
                      type="button"
                      className="arcops-overview-th-sort"
                      data-active={activeSort === 'traffic' ? 'true' : undefined}
                      onClick={() => setSortMode('traffic')}
                    >
                      Traffic &amp; Search
                    </button>
                  </Table.Head>
                  <Table.Head>
                    <button
                      type="button"
                      className="arcops-overview-th-sort"
                      data-active={activeSort === 'attention' ? 'true' : undefined}
                      onClick={() => setSortMode('attention')}
                    >
                      Inbox
                    </button>
                  </Table.Head>
                  <Table.Head>
                    <button
                      type="button"
                      className="arcops-overview-th-sort"
                      data-active={activeSort === 'attention' ? 'true' : undefined}
                      onClick={() => setSortMode('attention')}
                    >
                      Signals &amp; Health
                    </button>
                  </Table.Head>
                  <Table.Head>Actions</Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {sortedProducts.map((product) => {
                  const paymentsReady = Boolean(
                    product.has_payments ||
                    product.net_revenue_30d_cents !== 0 ||
                    product.charge_count_30d > 0,
                  );
                  const revScaleVal = Math.max(product.net_revenue_30d_cents, product.mrr_cents);
                  const revBarPct =
                    paymentsReady && revScaleVal > 0 && maxRevCents > 0
                      ? Math.max(4, Math.round((revScaleVal / maxRevCents) * 100))
                      : 0;
                  const trafficReady = Boolean(product.has_tracker || product.has_gsc);
                  const trafficVal = product.has_tracker
                    ? product.visitors_7d
                    : product.gsc_clicks_30d;
                  const trafficDenominator = product.has_tracker ? maxVisitors7d : maxGscClicks30d;
                  const trafficBarPct =
                    trafficReady && trafficVal > 0 && trafficDenominator > 0
                      ? Math.max(4, Math.round((trafficVal / trafficDenominator) * 100))
                      : 0;
                  const hasInboxAlert = product.pending_approvals > 0 || product.unread_threads > 0;
                  const { criticalCount, otherOpenCount } = summarizeProductIssues(product);
                  const healthAlerts: Array<{
                    key: string;
                    label: string;
                    tone: 'error' | 'warn';
                  }> = [];
                  if (product.oauth_health === 'error') {
                    healthAlerts.push({ key: 'oauth', label: 'OAuth error', tone: 'error' });
                  }
                  if (product.fact_sheet_health === 'stale') {
                    healthAlerts.push({ key: 'facts', label: 'Facts stale', tone: 'warn' });
                  }
                  if (product.daemon_health === 'offline') {
                    healthAlerts.push({ key: 'daemon', label: 'Daemon offline', tone: 'warn' });
                  }
                  const healthTitle = `OAuth: ${product.oauth_health} · Daemon: ${product.daemon_health} · Facts: ${product.fact_sheet_health}`;

                  return (
                    <Table.Row
                      key={product.id}
                      className="arcops-overview-pulse-row"
                      onClick={() => goAnalytics(product.id)}
                    >
                      <Table.Cell>
                        <div className="arcops-overview-pulse-product">
                          <SiteMark
                            name={product.name}
                            domain={product.domain}
                            logoUrl={product.logo_url}
                            size="small"
                          />
                          <div className="arcops-overview-pulse-product-meta">
                            <button
                              type="button"
                              className="arcops-overview-product-link"
                              onClick={(e) => {
                                e.stopPropagation();
                                goAnalytics(product.id);
                              }}
                            >
                              {product.name}
                            </button>
                            <small>{product.domain}</small>
                          </div>
                        </div>
                      </Table.Cell>

                      <Table.Cell>
                        <div className="arcops-overview-pulse-metric">
                          <strong
                            data-muted={
                              !paymentsReady ||
                              (product.net_revenue_30d_cents === 0 && product.mrr_cents === 0)
                                ? 'true'
                                : undefined
                            }
                          >
                            {paymentsReady
                              ? formatMoneyCents(product.net_revenue_30d_cents)
                              : 'Not connected'}
                          </strong>
                          {revBarPct > 0 && (
                            <div className="arcops-overview-metric-bar" aria-hidden="true">
                              <div
                                className="arcops-overview-metric-bar-fill"
                                style={{ width: `${revBarPct}%` }}
                              />
                            </div>
                          )}
                          <small>
                            {paymentsReady
                              ? `${formatCount(product.charge_count_30d)} charges · MRR ${formatMoneyCard(product.mrr_cents)}`
                              : 'Connect Stripe or OxaPay'}
                          </small>
                        </div>
                      </Table.Cell>

                      <Table.Cell>
                        <div className="arcops-overview-pulse-metric">
                          <strong
                            data-muted={!trafficReady || trafficVal === 0 ? 'true' : undefined}
                          >
                            {product.has_tracker
                              ? `${formatCount(product.visitors_7d)} visitors (7d)`
                              : product.has_gsc
                                ? `${formatCompactCount(product.gsc_clicks_30d)} clicks (30d)`
                                : 'Not connected'}
                          </strong>
                          {trafficBarPct > 0 && (
                            <div className="arcops-overview-metric-bar" aria-hidden="true">
                              <div
                                className="arcops-overview-metric-bar-fill"
                                data-tone="traffic"
                                style={{ width: `${trafficBarPct}%` }}
                              />
                            </div>
                          )}
                          <small>
                            {trafficReady
                              ? product.has_gsc
                                ? `${formatCompactCount(product.gsc_clicks_30d)} clicks · ${formatCompactCount(product.gsc_impressions_30d)} impr`
                                : `${formatCompactCount(product.pageviews_7d)} pageviews (7d)`
                              : 'Install Tracker or GSC'}
                          </small>
                        </div>
                      </Table.Cell>

                      <Table.Cell>
                        <div className="arcops-overview-pulse-metric">
                          <div className="arcops-overview-inbox-value">
                            {hasInboxAlert && (
                              <span className="arcops-overview-inbox-alert" aria-hidden="true" />
                            )}
                            <strong data-muted={product.open_threads === 0 ? 'true' : undefined}>
                              {formatCount(product.open_threads)} open
                            </strong>
                          </div>
                          <small>
                            {formatCount(product.pending_approvals)} approvals ·{' '}
                            {formatCount(product.unread_threads)} unread
                          </small>
                        </div>
                      </Table.Cell>

                      <Table.Cell>
                        <div className="arcops-overview-signals-cell">
                          <div className="arcops-overview-signals-badges">
                            {criticalCount > 0 && (
                              <Badge variant="error">{formatCount(criticalCount)} critical</Badge>
                            )}
                            {otherOpenCount > 0 && (
                              <Badge variant={criticalCount > 0 ? 'warning' : 'info'}>
                                {criticalCount > 0
                                  ? `+${formatCount(otherOpenCount)} open`
                                  : `${formatCount(otherOpenCount)} open`}
                              </Badge>
                            )}
                            {criticalCount === 0 && otherOpenCount === 0 && (
                              <Badge variant="success">0 issues</Badge>
                            )}
                          </div>
                          <div className="arcops-overview-health-compact">
                            {healthAlerts.map((alert) => (
                              <span
                                key={alert.key}
                                className="arcops-overview-health-alert"
                                data-tone={alert.tone}
                              >
                                {alert.label}
                              </span>
                            ))}
                            <span
                              className="arcops-overview-health-dots-compact"
                              title={healthTitle}
                              aria-label={healthTitle}
                            >
                              <span
                                className="arcops-overview-health-dot"
                                data-tone={dotToneForOAuth(product.oauth_health)}
                                aria-hidden="true"
                              />
                              <span
                                className="arcops-overview-health-dot"
                                data-tone={dotToneForDaemon(product.daemon_health)}
                                aria-hidden="true"
                              />
                              <span
                                className="arcops-overview-health-dot"
                                data-tone={dotToneForFactSheet(product.fact_sheet_health)}
                                aria-hidden="true"
                              />
                            </span>
                            <span className="arcops-overview-setup-count">
                              Setup {product.setup_completed}/{product.setup_total}
                            </span>
                          </div>
                        </div>
                      </Table.Cell>

                      <Table.Cell>
                        <div className="arcops-overview-row-actions">
                          <Button
                            variant="secondary"
                            size="sm"
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              goAnalytics(product.id);
                            }}
                          >
                            Analytics
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              goInbox(product.id);
                            }}
                          >
                            Inbox
                            {product.unread_threads > 0 && (
                              <span className="arcops-overview-btn-count">
                                {formatCompactCount(product.unread_threads)}
                              </span>
                            )}
                          </Button>
                        </div>
                      </Table.Cell>
                    </Table.Row>
                  );
                })}
              </Table.Body>
            </Table>
          </div>
        </LayerCard>
      </div>

      {activeIssueId && activeIssueId > 0 && (
        <IssueTriageDrawer
          workspaceId={workspaceId}
          workspaceSlug={workspaceSlug}
          issueId={activeIssueId}
          initialIssue={selectedIssueObj}
          onClose={() => setActiveIssueId(undefined)}
        />
      )}
    </div>
  );
}
