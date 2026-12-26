import { useNavigate, useSearch } from '@tanstack/react-router';
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowBendUpLeftIcon,
  ArrowLeftIcon,
  ArrowsClockwiseIcon,
  CaretDownIcon,
  CaretLeftIcon,
  CaretRightIcon,
  CheckIcon,
  CopyIcon,
  GlobeSimpleIcon,
  LightningIcon,
  MagnifyingGlassIcon,
  PaperclipIcon,
  ProhibitIcon,
  TrashIcon,
  WarningCircleIcon,
  XIcon,
} from '@phosphor-icons/react';
import { Menu } from '@base-ui/react/menu';

import { EmailHtmlFrame } from '@/ui/email-html-frame';
import { openConnectorPopup, subscribeConnectorCompletion } from '@/ui/connector-popup';
import { WorkspaceInboxSkeleton } from '@/ui/loading-states';
import {
  channelBadgeLabel,
  draftApprovalLabel,
  formatTelegramHandle,
  isPublicGroupDraftSafetyBlocked,
  readJson,
  type InboxChannelFilter,
  type InboxClassification,
  type InboxDraftItem,
  type InboxMessage,
  type InboxMessageBody,
  type InboxQueueThread,
  type InboxSiteSummary,
  type InboxThread,
  type InboxThreadDecision,
  type InboxThreadDetail,
  type TelegramLinkTokenResponse,
  type ThreadCounts,
} from '@/ui/inbox';
import { apiFetch } from '@/ui/query-request';

const ASSISTANT_AVATAR_URL = '/arcops-icon.png';
import {
  emailConnectionsQueryOptions,
  inboxCustomerContextQueryOptions,
  inboxMessageBodyQueryOptions,
  inboxSummaryQueryOptions,
  inboxThreadDraftJobsQueryOptions,
  inboxThreadQueryOptions,
  inboxThreadsQueryOptions,
  siteAgentRuntimesQueryOptions,
  siteEmailChannelsQueryOptions,
  siteFactsQueryOptions,
  siteTelegramBotsQueryOptions,
  type InboxDraftJob,
} from '@/ui/query-options';
import { useWorkspaceRoute } from '@/ui/workspace-route';
import '@/ui/inbox-delivery.css';
import './inbox-view.css';
import './employee-inbox-view.css';
import { BuiSelectionActions } from './bui-primitives';

export {
  INBOX_CHANNELS,
  INBOX_FOCUS_MODES,
  INBOX_STATUSES,
  inboxChannelParam,
  inboxFocusParam,
  inboxStatusParam,
  positiveIntParam,
  type InboxChannelSearchFilter,
  type InboxFocusMode,
  type InboxStatusFilter,
} from './inbox-params';
import type { InboxChannelSearchFilter, InboxFocusMode, InboxStatusFilter } from './inbox-params';

export type PendingDraftTarget = {
  threadId: number;
  siteId: number;
  subject: string;
  remainingCount: number;
};

const CHANNEL_FILTER_PILLS: ReadonlyArray<{ value: InboxChannelFilter; label: string }> = [
  { value: 'all', label: 'All' },
  { value: 'email', label: 'Email' },
  { value: 'telegram', label: 'Telegram' },
];

const MAX_REPLY_ATTACHMENT_COUNT = 10;
const MAX_REPLY_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const CLOUDFLARE_RAW_ATTACHMENT_WARN_BYTES = Math.floor(3.5 * 1024 * 1024);

type MailFilterTab = 'all' | 'open' | 'spam';

const MAIL_FILTER_TABS: ReadonlyArray<{ value: MailFilterTab; label: string }> = [
  { value: 'all', label: 'Primary' },
  { value: 'open', label: 'Needs review' },
  { value: 'spam', label: 'Spam & Blocked' },
];

function classificationBadgeMeta(
  classification: InboxClassification | null | undefined,
  status: string,
): { label: string; background: string; color: string } | null {
  if (classification === 'phishing') {
    return { label: 'Phishing', background: '#fef2f2', color: '#b91c1c' };
  }
  if (classification === 'marketing') {
    return { label: 'Marketing', background: '#eef2ff', color: '#4338ca' };
  }
  if (classification === 'auto_reply') {
    return { label: 'Auto-reply', background: '#f1f5f9', color: '#475569' };
  }
  if (classification === 'spam' || status === 'spam') {
    return { label: 'Spam', background: '#fef2f2', color: '#dc2626' };
  }
  return null;
}

type DecisionPill = { label: string; background: string; color: string; title?: string };

const DECISION_INTENT_LABELS: Record<string, string> = {
  buyer_rfq: 'RFQ',
  supplier_pitch: 'Supplier',
  partnership_or_media: 'Partner',
  order_or_general_support: 'Order',
  spam_or_marketing: 'Spam',
  customer_support: 'Support',
  billing_or_payment: 'Billing',
  legal_or_compliance: 'Legal',
  security_or_infra_alert: 'Security',
  legit_partnership: 'Partner',
  cold_sales_pitch: 'Sales Pitch',
  spam_or_noise: 'Noise',
};

function decisionPillsMeta(decision: InboxThreadDecision | null | undefined): DecisionPill[] {
  if (!decision || decision.status !== 'completed') return [];
  const pills: DecisionPill[] = [];
  const signals = decision.signals ?? {};
  const intentLabel = decision.intent
    ? (DECISION_INTENT_LABELS[decision.intent] ?? decision.intent)
    : null;
  const confPct =
    typeof decision.intent_confidence === 'number'
      ? `${Math.round(decision.intent_confidence * 100)}%`
      : null;
  const scoreConfPct =
    typeof decision.score_confidence === 'number'
      ? `${Math.round(decision.score_confidence * 100)}%`
      : null;

  if (decision.profile === 'lead_gen') {
    if (typeof decision.quality_score === 'number') {
      const q = decision.quality_score;
      const tone =
        q >= 3.0
          ? { background: '#ecfdf5', color: '#047857' }
          : q >= 2.0
            ? { background: '#fffbeb', color: '#b45309' }
            : { background: '#f1f5f9', color: '#475569' };
      pills.push({
        label: `Q ${q.toFixed(1)}/4`,
        ...tone,
        title: `Lead quality ${q.toFixed(2)}/4${scoreConfPct ? ` (${scoreConfPct})` : ''}`,
      });
    }
    if (intentLabel) {
      const isNoise =
        decision.intent === 'supplier_pitch' || decision.intent === 'spam_or_marketing';
      pills.push({
        label: intentLabel,
        background: isNoise ? '#eef2ff' : '#f1f5f9',
        color: isNoise ? '#4338ca' : '#334155',
        title: `Intent: ${decision.intent}${confPct ? ` (${confPct})` : ''}`,
      });
    }
    if (Number(signals.is_b2b_or_repeat) >= 0.65) {
      pills.push({ label: 'B2B', background: '#eff6ff', color: '#1d4ed8' });
    }
    if (Number(signals.is_rush) >= 0.65) {
      pills.push({ label: 'Rush', background: '#fef2f2', color: '#b91c1c' });
    }
    if (signals.is_mass_blast === true) {
      pills.push({
        label: 'Mass',
        background: '#fef3c7',
        color: '#92400e',
        title: `${String(signals.mass_recipient_count ?? '')} recipients`,
      });
    }
    return pills;
  }

  if (typeof decision.severity_score === 'number') {
    const s = decision.severity_score;
    const sev =
      s >= 2.2
        ? { label: 'P0', background: '#fef2f2', color: '#b91c1c' }
        : s >= 1.5
          ? { label: 'P1', background: '#fffbeb', color: '#b45309' }
          : s >= 0.8
            ? { label: 'P2', background: '#f1f5f9', color: '#475569' }
            : { label: 'Noise', background: '#f1f5f9', color: '#64748b' };
    pills.push({
      ...sev,
      title: `Severity ${s.toFixed(2)}/3${scoreConfPct ? ` (${scoreConfPct})` : ''}`,
    });
  }
  if (intentLabel) {
    pills.push({
      label: intentLabel,
      background:
        decision.intent === 'security_or_infra_alert' || decision.intent === 'legal_or_compliance'
          ? '#fef3c7'
          : '#f1f5f9',
      color:
        decision.intent === 'security_or_infra_alert' || decision.intent === 'legal_or_compliance'
          ? '#92400e'
          : '#334155',
      title: `Intent: ${decision.intent}${confPct ? ` (${confPct})` : ''}`,
    });
  }
  if (Number(signals.is_high_value_or_enterprise) >= 0.65) {
    pills.push({ label: 'VIP', background: '#ecfdf5', color: '#047857' });
  }
  if (Number(signals.is_payment_or_dispute_risk) >= 0.65) {
    pills.push({ label: 'Risk', background: '#fef2f2', color: '#b91c1c' });
  }
  return pills;
}

export function defaultArcopsMailbox(domain: string, siteId?: number): string {
  const clean = (domain || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '');
  const slug = clean.split('.')[0]?.replace(/[^a-z0-9-]/g, '') || '';
  if (slug) return `${slug}@arcops.cc`;
  return siteId ? `site-${siteId}@arcops.cc` : 'mika@arcops.cc';
}

export function InboxView({ workspaceId, siteId }: { workspaceId: string; siteId: number }) {
  const queryClient = useQueryClient();
  const rawSearch = useSearch({ strict: false }) as {
    channel?: InboxChannelSearchFilter;
    status?: InboxStatusFilter;
    mailThread?: number;
    thread?: number;
    draft?: number;
    focus?: InboxFocusMode;
  };
  const navigate = useNavigate();

  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const [selectedProductFilter, setSelectedProductFilter] = useState<number | 'all'>('all');

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
    }, 160);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const activeChannel: InboxChannelFilter = rawSearch.channel ?? 'all';
  const showingSpam = rawSearch.status === 'spam';
  const activeTab: MailFilterTab = showingSpam ? 'spam' : 'all';
  const workspaceRoute = useWorkspaceRoute();
  const selectedThreadId =
    typeof rawSearch.mailThread === 'number' && rawSearch.mailThread > 0
      ? rawSearch.mailThread
      : typeof rawSearch.thread === 'number' && rawSearch.thread > 0
        ? rawSearch.thread
        : undefined;
  const requestedDraftId =
    typeof rawSearch.draft === 'number' && rawSearch.draft > 0 ? rawSearch.draft : undefined;
  // Legacy ?focus=draft links open directly inside the normal Workspace Inbox
  // with the sidebar intact and still scroll straight to the requested draft.
  const focusDraftMode = false;

  const summaryQuery = useQuery({
    ...inboxSummaryQueryOptions(workspaceId),
    enabled: Boolean(workspaceId),
  });

  const allSites = summaryQuery.data?.sites ?? [];
  const selectedSite: InboxSiteSummary | undefined =
    allSites.find((site) => site.id === siteId) ?? allSites[0];

  const effectiveFilterSiteId = selectedProductFilter === 'all' ? undefined : selectedProductFilter;

  const threadsQuery = useInfiniteQuery({
    ...inboxThreadsQueryOptions(workspaceId, effectiveFilterSiteId, {
      channel: activeChannel,
      status: activeTab,
      unread: false,
      search: debouncedSearch || undefined,
    }),
    enabled: Boolean(workspaceId && selectedSite),
    placeholderData: keepPreviousData,
  });

  const threadPages = threadsQuery.data?.pages;
  const allLoadedThreads = useMemo(() => {
    const raw = threadPages?.flatMap((page) => page.threads) ?? [];
    if (showingSpam) return raw;
    // Pin threads waiting for approval (status === 'open') at the very top, then chronological
    return [...raw].sort((a, b) => {
      const aDraft = a.status === 'open' ? 1 : 0;
      const bDraft = b.status === 'open' ? 1 : 0;
      if (aDraft !== bDraft) return bDraft - aDraft;
      return new Date(b.last_message_at).getTime() - new Date(a.last_message_at).getTime();
    });
  }, [showingSpam, threadPages]);
  const counts: ThreadCounts & { spam?: number } = threadPages?.[0]?.counts ?? {
    open: 0,
    waiting: 0,
    snoozed: 0,
    closed: 0,
    spam: 0,
  };
  const nextCursor = threadPages?.at(-1)?.nextCursor ?? null;

  const detailQuery = useQuery({
    ...inboxThreadQueryOptions(workspaceId, selectedThreadId ?? 0, requestedDraftId),
    enabled: Boolean(workspaceId && selectedThreadId && selectedSite),
  });

  const activeThreadSiteId =
    detailQuery.data?.thread.site_id ??
    allLoadedThreads.find((t) => t.id === selectedThreadId)?.site_id ??
    siteId;
  const activeThreadSite = allSites.find((s) => s.id === activeThreadSiteId) ?? selectedSite;

  const emailChannelsQuery = useQuery({
    ...siteEmailChannelsQueryOptions(workspaceId, activeThreadSite?.id ?? siteId),
    enabled: Boolean(workspaceId && (activeThreadSite?.id ?? siteId)),
    retry: false,
  });

  const targetChannelSiteId = effectiveFilterSiteId ?? selectedSite?.id ?? siteId;
  const telegramBotsQuery = useQuery({
    ...siteTelegramBotsQueryOptions(workspaceId, targetChannelSiteId),
    enabled: Boolean(workspaceId && targetChannelSiteId > 0),
    retry: false,
  });
  const hasActiveTelegramBot = (telegramBotsQuery.data?.bots ?? []).some(
    (b) => b.status === 'active',
  );

  const defaultMailbox = activeThreadSite
    ? defaultArcopsMailbox(activeThreadSite.domain, activeThreadSite.id)
    : `site-${siteId}@arcops.cc`;

  const customReceiveRoute = emailChannelsQuery.data?.effective_routing?.find(
    (r) => r.direction === 'receive' && r.status === 'active' && r.source !== 'none',
  );
  const activeMailboxAddress = customReceiveRoute?.address || defaultMailbox;
  const sendRoute = emailChannelsQuery.data?.effective_routing?.find((r) => r.direction === 'send');
  const isCloudflareSend = Boolean(
    sendRoute && sendRoute.provider === 'cloudflare_email' && sendRoute.source !== 'none',
  );

  const selectTab = (nextTab: MailFilterTab) => {
    void navigate({
      search: ((prev: Record<string, unknown>) => ({
        ...prev,
        status: nextTab === 'all' ? undefined : (nextTab as InboxStatusFilter),
        mailThread: undefined,
      })) as never,
    });
  };

  const selectChannel = (nextChannel: InboxChannelFilter) => {
    void navigate({
      search: ((prev: Record<string, unknown>) => ({
        ...prev,
        channel: nextChannel === 'all' ? undefined : nextChannel,
        mailThread: undefined,
      })) as never,
    });
  };

  const openThread = (nextThreadId: number) => {
    void navigate({
      search: ((prev: Record<string, unknown>) => ({
        ...prev,
        mailThread: nextThreadId,
      })) as never,
    });
  };

  const closeThread = () => {
    void navigate({
      search: ((prev: Record<string, unknown>) => ({
        ...prev,
        mailThread: undefined,
        draft: undefined,
        focus: undefined,
      })) as never,
    });
  };

  const exitFocus = () => {
    void navigate({
      search: ((prev: Record<string, unknown>) => ({
        ...prev,
        focus: undefined,
        draft: undefined,
      })) as never,
    });
  };

  const pendingApprovalThreads = useMemo(
    () =>
      allLoadedThreads.filter(
        (t) =>
          t.id !== selectedThreadId &&
          t.status !== 'closed' &&
          t.status !== 'spam' &&
          t.draft_count > 0,
      ),
    [allLoadedThreads, selectedThreadId],
  );
  const nextPendingDraft: PendingDraftTarget | null = pendingApprovalThreads[0]
    ? {
        threadId: pendingApprovalThreads[0].id,
        siteId: pendingApprovalThreads[0].site_id,
        subject: pendingApprovalThreads[0].subject ?? '(no subject)',
        remainingCount: pendingApprovalThreads.length,
      }
    : null;

  const openNextPendingDraft = (target: PendingDraftTarget) => {
    void navigate({
      search: ((prev: Record<string, unknown>) => ({
        ...prev,
        site: target.siteId,
        mailThread: target.threadId,
        draft: undefined,
        focus: rawSearch.focus,
      })) as never,
    });
  };

  const prefetchThread = (prefetchId: number) => {
    if (!workspaceId || prefetchId === selectedThreadId) return;
    void queryClient.prefetchQuery(inboxThreadQueryOptions(workspaceId, prefetchId));
  };

  const refresh = async () => {
    setRefreshing(true);
    await queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'inbox'] });
    setRefreshing(false);
  };

  useEffect(() => {
    if (!workspaceId || typeof EventSource === 'undefined') return undefined;
    const source = new EventSource('/api/inbox/events');
    const onChange = () => {
      void queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId, 'inbox'] });
    };
    source.addEventListener('message', onChange);
    source.addEventListener('thread_new', onChange);
    source.addEventListener('thread_updated', onChange);
    return () => source.close();
  }, [queryClient, workspaceId]);

  if (summaryQuery.isPending) {
    return (
      <div className="arcops-inbox-view">
        <WorkspaceInboxSkeleton />
      </div>
    );
  }

  if (summaryQuery.isError || !selectedSite) {
    return (
      <div className="arcops-inbox-view">
        <div className="mika-mail-empty-pane">
          <strong>Unable to load mailbox</strong>
          <p>{summaryQuery.error ? errorMessage(summaryQuery.error) : 'Product not found.'}</p>
          <button type="button" className="mika-mail-secondary-btn" onClick={() => void refresh()}>
            Retry
          </button>
        </div>
      </div>
    );
  }

  // Prev / Next thread navigation when inside detail view
  const currentIndex = selectedThreadId
    ? allLoadedThreads.findIndex((t) => t.id === selectedThreadId)
    : -1;
  const prevThread = currentIndex > 0 ? allLoadedThreads[currentIndex - 1] : undefined;
  const nextThread =
    currentIndex >= 0 && currentIndex < allLoadedThreads.length - 1
      ? allLoadedThreads[currentIndex + 1]
      : undefined;

  return (
    <div className="arcops-inbox-view">
      {selectedThreadId && activeThreadSite ? (
        /* ─── View 2: Full-Width Thread Detail View (Clicked from List) ─── */
        <MailDetailScreen
          site={activeThreadSite}
          workspaceId={workspaceId}
          activeMailboxAddress={activeMailboxAddress}
          isCloudflareSend={isCloudflareSend}
          loading={detailQuery.isPending}
          error={detailQuery.isError ? errorMessage(detailQuery.error) : null}
          detail={detailQuery.data ?? null}
          requestedDraftId={requestedDraftId}
          focusDraftMode={focusDraftMode}
          nextPendingDraft={nextPendingDraft}
          positionLabel={
            currentIndex >= 0 ? `${currentIndex + 1} of ${allLoadedThreads.length}` : undefined
          }
          onBack={closeThread}
          onExitFocus={exitFocus}
          onOpenNextPending={openNextPendingDraft}
          onPrev={prevThread ? () => openThread(prevThread.id) : undefined}
          onNext={nextThread ? () => openThread(nextThread.id) : undefined}
          onRefresh={() => void refresh()}
        />
      ) : (
        /* ─── View 1: Full-Width Gmail-Style Single-Line Table View ─────── */
        <div className="mika-gmail-stage">
          {/* Top Search & Utility Bar (No Tab Bar — Drafts Pinned at Top + Quiet Spam Toggle) */}
          <header className="mika-gmail-topbar">
            <div className="mika-gmail-search-pill">
              <MagnifyingGlassIcon size={16} className="mika-gmail-search-icon" />
              <input
                type="search"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder={showingSpam ? 'Search spam & blocked…' : 'Search inbox…'}
                aria-label="Search inbox"
              />
              {searchInput && (
                <button
                  type="button"
                  className="mika-gmail-search-clear"
                  onClick={() => setSearchInput('')}
                  aria-label="Clear search"
                >
                  <XIcon size={13} />
                </button>
              )}
            </div>

            <div className="mika-gmail-topbar-right">
              <div className="mika-gmail-product-filters" role="group" aria-label="Channel filter">
                {CHANNEL_FILTER_PILLS.map((pill) => (
                  <button
                    key={pill.value}
                    type="button"
                    className={`mika-gmail-product-filter-btn${activeChannel === pill.value ? ' is-active' : ''}`}
                    onClick={() => selectChannel(pill.value)}
                  >
                    {pill.label}
                  </button>
                ))}
              </div>
              {allSites.length > 1 && (
                <div className="mika-gmail-product-filters">
                  <button
                    type="button"
                    className={`mika-gmail-product-filter-btn${selectedProductFilter === 'all' ? ' is-active' : ''}`}
                    onClick={() => setSelectedProductFilter('all')}
                  >
                    All products
                  </button>
                  {allSites.map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      className={`mika-gmail-product-filter-btn${selectedProductFilter === s.id ? ' is-active' : ''}`}
                      onClick={() => setSelectedProductFilter(s.id)}
                    >
                      {s.name || s.domain}
                    </button>
                  ))}
                </div>
              )}
              <button
                type="button"
                className={`mika-gmail-spam-toggle${showingSpam ? ' is-active' : ''}`}
                onClick={() => selectTab(showingSpam ? 'all' : 'spam')}
                title={showingSpam ? 'Return to main mailbox' : 'View intercepted spam & blocklist'}
              >
                <ProhibitIcon size={13} />
                <span>Spam{counts.spam ? ` · ${counts.spam}` : ''}</span>
              </button>

              <span className="mika-gmail-range-label">
                {allLoadedThreads.length > 0
                  ? `1–${allLoadedThreads.length} of ${allLoadedThreads.length}`
                  : '0 conversations'}
              </span>
              <button
                type="button"
                className="mika-mail-icon-btn"
                onClick={() => void refresh()}
                title="Refresh inbox"
                aria-label="Refresh inbox"
              >
                <ArrowsClockwiseIcon size={15} className={refreshing ? 'arcops-spin' : undefined} />
              </button>
            </div>
          </header>

          {showingSpam && <MailBlocklistBar siteId={siteId} onUpdated={() => void refresh()} />}

          {/* Full-Width Single-Line Rows */}
          <MailTableList
            siteId={siteId}
            loading={threadsQuery.isPending}
            error={threadsQuery.isError ? errorMessage(threadsQuery.error) : null}
            threads={allLoadedThreads}
            activeChannel={activeChannel}
            activeTab={activeTab}
            searchQuery={debouncedSearch}
            hasActiveTelegramBot={hasActiveTelegramBot}
            onConnectTelegram={
              workspaceRoute.onOpenConnectAppsModal
                ? () => workspaceRoute.onOpenConnectAppsModal?.('telegram')
                : undefined
            }
            onConnectEmail={
              workspaceRoute.onOpenConnectAppsModal
                ? () => workspaceRoute.onOpenConnectAppsModal?.('cloudflare_email')
                : undefined
            }
            hasMore={Boolean(nextCursor)}
            loadingMore={threadsQuery.isFetchingNextPage}
            onSelect={openThread}
            onPrefetch={prefetchThread}
            onLoadMore={() => void threadsQuery.fetchNextPage()}
            onRetry={() => void threadsQuery.refetch()}
            onRefresh={() => void refresh()}
          />
        </div>
      )}
    </div>
  );
}

/* ─── Full-Width Single-Line Table List (Gmail / Superhuman Style) ────── */

function MailTableList({
  siteId,
  loading,
  error,
  threads,
  activeChannel,
  activeTab,
  searchQuery,
  hasActiveTelegramBot,
  onConnectTelegram,
  onConnectEmail,
  hasMore,
  loadingMore,
  onSelect,
  onPrefetch,
  onLoadMore,
  onRetry,
  onRefresh,
}: {
  siteId: number;
  loading: boolean;
  error: string | null;
  threads: InboxQueueThread[];
  activeChannel: InboxChannelFilter;
  activeTab: MailFilterTab;
  searchQuery: string;
  hasActiveTelegramBot: boolean;
  onConnectTelegram?: () => void;
  onConnectEmail?: () => void;
  hasMore: boolean;
  loadingMore: boolean;
  onSelect: (threadId: number) => void;
  onPrefetch: (threadId: number) => void;
  onLoadMore: () => void;
  onRetry: () => void;
  onRefresh: () => void;
}) {
  const queryClient = useQueryClient();

  const quickBlockSender = async (e: React.MouseEvent, email: string | null) => {
    e.stopPropagation();
    if (!email) return;
    await fetch(`/api/sites/${siteId}/inbox/blocklist`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'block', pattern: email, markExistingSpam: true }),
    });
    await queryClient.invalidateQueries({ queryKey: ['site', siteId, 'inbox', 'blocklist'] });
    onRefresh();
  };

  if (loading) {
    return (
      <div className="mika-gmail-list" role="list" aria-busy="true" aria-label="Loading emails">
        {Array.from({ length: 10 }, (_, idx) => (
          <div
            key={idx}
            className="mika-gmail-row"
            style={{ cursor: 'default' }}
            aria-hidden="true"
          >
            <div className="mika-gmail-col-sender">
              <span className="mika-gmail-status-dot" />
              <span
                className="skeleton"
                style={{ width: idx % 2 === 0 ? 116 : 92, height: 13, borderRadius: 6 }}
              />
            </div>
            <div
              className="mika-gmail-col-body"
              style={{ display: 'flex', alignItems: 'center', gap: 8 }}
            >
              <span className="skeleton" style={{ width: 52, height: 18, borderRadius: 6 }} />
              <span
                className="skeleton"
                style={{ width: idx % 3 === 0 ? '64%' : '52%', height: 13, borderRadius: 6 }}
              />
            </div>
            <div className="mika-gmail-col-meta">
              <span className="skeleton" style={{ width: 42, height: 12, borderRadius: 6 }} />
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (error) {
    return (
      <div className="mika-mail-empty-pane">
        <strong>Could not load conversations</strong>
        <p>{error}</p>
        <button type="button" className="mika-mail-secondary-btn" onClick={onRetry}>
          Try again
        </button>
      </div>
    );
  }

  if (threads.length === 0) {
    const emptyTitle = searchQuery
      ? 'No matching conversations'
      : activeTab === 'open'
        ? 'All caught up'
        : activeTab === 'spam'
          ? 'No spam threads'
          : activeChannel === 'telegram'
            ? hasActiveTelegramBot
              ? 'No Telegram threads yet'
              : 'Telegram Support Bot not connected'
            : activeChannel === 'email'
              ? 'No email threads yet'
              : 'No conversations yet';
    const emptyBody = searchQuery
      ? `No conversations matched "${searchQuery}".`
      : activeTab === 'open'
        ? 'No drafts waiting for your approval right now.'
        : activeTab === 'spam'
          ? 'Intercepted spam and blocked senders appear here.'
          : activeChannel === 'telegram'
            ? hasActiveTelegramBot
              ? 'Customer DMs and @mentions/replies in allowed Telegram groups appear here.'
              : 'Connect a Telegram Support Bot to handle DMs and public-group @mentions inside Unified Inbox.'
            : activeChannel === 'email'
              ? 'Inbound and outbound support emails for your product will appear here.'
              : 'Customer conversations across Email and Telegram will appear here.';

    return (
      <div className="mika-mail-empty-pane">
        <strong>{emptyTitle}</strong>
        <p>{emptyBody}</p>
        {!searchQuery &&
          activeTab !== 'spam' &&
          !hasActiveTelegramBot &&
          activeChannel !== 'email' && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                flexWrap: 'wrap',
                marginTop: 10,
              }}
            >
              {onConnectTelegram && (
                <button type="button" className="mika-mail-approve-btn" onClick={onConnectTelegram}>
                  Connect Telegram Bot
                </button>
              )}
              {activeChannel === 'all' && onConnectEmail && (
                <button type="button" className="mika-mail-secondary-btn" onClick={onConnectEmail}>
                  Configure Email Domain
                </button>
              )}
            </div>
          )}
      </div>
    );
  }

  return (
    <div className="mika-gmail-list" role="list">
      {threads.map((thread) => {
        const hasDraft =
          thread.status !== 'closed' && thread.status !== 'spam' && thread.draft_count > 0;
        const needsApproval = thread.status === 'open' || hasDraft;
        const tgHandle =
          thread.contact_handle || formatTelegramHandle(thread.tg_username, thread.tg_user_id);
        const customerLabel =
          thread.contact_name ||
          thread.contact_email ||
          tgHandle ||
          formatThreadParticipants(thread, thread.site_domain);
        const senderEmail =
          thread.contact_email ||
          (thread.channel === 'telegram'
            ? tgHandle || 'Telegram'
            : formatThreadParticipants(thread, thread.site_domain));
        const canBlockEmail = Boolean(
          thread.channel !== 'telegram' && senderEmail && senderEmail.includes('@'),
        );
        const channelText = channelBadgeLabel(thread.channel, thread.visibility);
        const channelChipStyle =
          thread.channel === 'telegram'
            ? thread.visibility === 'public_group'
              ? { background: '#fef3c7', color: '#92400e', fontWeight: 600 }
              : { background: '#eff6ff', color: '#1d4ed8', fontWeight: 600 }
            : { background: '#f1f5f9', color: '#475569', fontWeight: 550 };
        const classificationBadge = classificationBadgeMeta(thread.classification, thread.status);

        return (
          <div
            key={thread.id}
            role="listitem"
            tabIndex={0}
            className={`mika-gmail-row${needsApproval ? ' is-unread' : ' is-read'}`}
            onMouseEnter={() => onPrefetch(thread.id)}
            onFocus={() => onPrefetch(thread.id)}
            onClick={() => onSelect(thread.id)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onSelect(thread.id);
              }
            }}
          >
            {/* Col 1: Sender + Message Count */}
            <div className="mika-gmail-col-sender">
              <span
                className={`mika-gmail-status-dot${needsApproval ? ' is-active' : ''}`}
                aria-hidden="true"
              />
              <span className="mika-gmail-sender-name" title={senderEmail}>
                {customerLabel}
              </span>
              {thread.message_count > 1 && (
                <span className="mika-gmail-msg-count">{thread.message_count}</span>
              )}
            </div>

            {/* Col 2: [Channel] + [Draft] + [Spam] + [Product] + [Revenue] + Subject · Inline Snippet */}
            <div className="mika-gmail-col-body">
              <span className="mika-gmail-product-chip" style={channelChipStyle}>
                {channelText}
              </span>
              {hasDraft && <span className="mika-gmail-draft-chip">Draft</span>}
              {classificationBadge && (
                <span
                  className="mika-gmail-product-chip"
                  style={{
                    background: classificationBadge.background,
                    color: classificationBadge.color,
                    fontWeight: 600,
                  }}
                  title={thread.classification_reason ?? classificationBadge.label}
                >
                  {classificationBadge.label}
                </span>
              )}
              {decisionPillsMeta(thread.decision).map((pill) => (
                <span
                  key={pill.label}
                  className="mika-gmail-product-chip"
                  style={{
                    background: pill.background,
                    color: pill.color,
                    fontWeight: 600,
                  }}
                  title={pill.title ?? pill.label}
                >
                  {pill.label}
                </span>
              ))}
              {(thread.site_name || thread.site_domain) && (
                <span className="mika-gmail-product-chip">
                  {thread.site_name || thread.site_domain}
                </span>
              )}
              {(thread.customer_net_revenue_cents ?? 0) > 0 && (
                <span
                  className="mika-gmail-product-chip"
                  style={{
                    background: '#ecfdf5',
                    color: '#047857',
                    fontWeight: 600,
                  }}
                  title="Customer lifetime net revenue"
                >
                  ${((thread.customer_net_revenue_cents ?? 0) / 100).toFixed(2)}
                </span>
              )}
              {(thread.customer_total_sessions ?? 0) > 0 && (
                <span
                  className="mika-gmail-product-chip"
                  style={{
                    background: '#f1f5f9',
                    color: '#475569',
                  }}
                >
                  {thread.customer_total_sessions} sess
                </span>
              )}
              <span className="mika-gmail-subject">{thread.subject || '(no subject)'}</span>
              {thread.latest_snippet && (
                <span className="mika-gmail-snippet"> · {thread.latest_snippet}</span>
              )}
            </div>

            {/* Col 3: Date + Hover Quick Actions */}
            <div className="mika-gmail-col-meta">
              {thread.has_attachments && (
                <PaperclipIcon size={13} className="mika-gmail-clip" aria-label="Has attachment" />
              )}
              <span className="mika-gmail-date">{formatGmailDate(thread.last_message_at)}</span>
              {canBlockEmail && (
                <button
                  type="button"
                  className="mika-gmail-hover-action"
                  title={`Block ${senderEmail}`}
                  aria-label={`Block ${senderEmail}`}
                  onClick={(e) => void quickBlockSender(e, senderEmail)}
                >
                  <ProhibitIcon size={14} />
                </button>
              )}
            </div>
          </div>
        );
      })}

      {hasMore && (
        <div className="mika-gmail-load-more-row">
          <button
            type="button"
            className="mika-mail-secondary-btn"
            disabled={loadingMore}
            onClick={onLoadMore}
          >
            {loadingMore ? 'Loading…' : 'Load older messages'}
          </button>
        </div>
      )}
    </div>
  );
}

/* ─── View 2: Full-Width Thread Detail Screen ────────────────────────── */

function MailDetailScreen({
  site,
  workspaceId,
  activeMailboxAddress,
  isCloudflareSend,
  loading,
  error,
  detail,
  requestedDraftId,
  focusDraftMode = false,
  nextPendingDraft = null,
  positionLabel,
  onBack,
  onExitFocus,
  onOpenNextPending,
  onPrev,
  onNext,
  onRefresh,
}: {
  site: InboxSiteSummary;
  workspaceId: string;
  activeMailboxAddress: string;
  isCloudflareSend: boolean;
  loading: boolean;
  error: string | null;
  detail: InboxThreadDetail | null;
  requestedDraftId?: number;
  focusDraftMode?: boolean;
  nextPendingDraft?: PendingDraftTarget | null;
  positionLabel?: string;
  onBack: () => void;
  onExitFocus?: () => void;
  onOpenNextPending?: (target: PendingDraftTarget) => void;
  onPrev?: () => void;
  onNext?: () => void;
  onRefresh: () => void;
}) {
  if (loading) {
    return (
      <section
        className="mika-gmail-detail-stage"
        aria-busy="true"
        aria-label="Loading conversation"
      >
        <header className="mika-gmail-detail-topbar">
          <button type="button" className="mika-gmail-back-btn" onClick={onBack}>
            <ArrowLeftIcon size={16} />
            <span>Back to mail</span>
          </button>
        </header>
        <div className="mika-gmail-detail-scroll" aria-hidden="true">
          <div className="mika-gmail-detail-container">
            <div className="mika-gmail-subject-header">
              <span
                className="skeleton"
                style={{ display: 'block', width: 'min(28rem, 68%)', height: 22, borderRadius: 8 }}
              />
            </div>
            <div className="mika-mail-timeline">
              <div className="mika-mail-msg-item">
                <div className="mika-mail-msg-head">
                  <span
                    className="skeleton"
                    style={{ width: 36, height: 36, borderRadius: 999, flex: 'none' }}
                  />
                  <div className="mika-mail-msg-head-main">
                    <div className="mika-mail-msg-sender-stack" style={{ gap: 6 }}>
                      <span
                        className="skeleton"
                        style={{ width: 140, height: 13, borderRadius: 6 }}
                      />
                      <span
                        className="skeleton"
                        style={{ width: 96, height: 11, borderRadius: 6 }}
                      />
                    </div>
                    <span className="skeleton" style={{ width: 64, height: 12, borderRadius: 6 }} />
                  </div>
                </div>
                <div className="mika-mail-msg-content" style={{ display: 'grid', gap: 10 }}>
                  <span
                    className="skeleton"
                    style={{ width: '92%', height: 13, borderRadius: 6 }}
                  />
                  <span
                    className="skeleton"
                    style={{ width: '84%', height: 13, borderRadius: 6 }}
                  />
                  <span
                    className="skeleton"
                    style={{ width: '58%', height: 13, borderRadius: 6 }}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>
    );
  }

  if (error || !detail) {
    return (
      <section className="mika-gmail-detail-stage">
        <header className="mika-gmail-detail-topbar">
          <button type="button" className="mika-gmail-back-btn" onClick={onBack}>
            <ArrowLeftIcon size={16} />
            <span>Back to mail</span>
          </button>
        </header>
        <div className="mika-mail-empty-pane">
          <strong>Unable to load conversation</strong>
          <p>{error || 'Conversation not found.'}</p>
        </div>
      </section>
    );
  }

  return (
    <MailThreadReader
      key={detail.thread.id}
      site={site}
      workspaceId={workspaceId}
      activeMailboxAddress={activeMailboxAddress}
      isCloudflareSend={isCloudflareSend}
      detail={detail}
      requestedDraftId={requestedDraftId}
      focusDraftMode={focusDraftMode}
      nextPendingDraft={nextPendingDraft}
      positionLabel={positionLabel}
      onBack={onBack}
      onExitFocus={onExitFocus}
      onOpenNextPending={onOpenNextPending}
      onPrev={onPrev}
      onNext={onNext}
      onRefresh={onRefresh}
    />
  );
}

function MailThreadReader({
  site,
  workspaceId,
  activeMailboxAddress,
  isCloudflareSend,
  detail,
  requestedDraftId,
  focusDraftMode = false,
  nextPendingDraft = null,
  positionLabel,
  onBack,
  onExitFocus,
  onOpenNextPending,
  onPrev,
  onNext,
  onRefresh,
}: {
  site: InboxSiteSummary;
  workspaceId: string;
  activeMailboxAddress: string;
  isCloudflareSend: boolean;
  detail: InboxThreadDetail;
  requestedDraftId?: number;
  focusDraftMode?: boolean;
  nextPendingDraft?: PendingDraftTarget | null;
  positionLabel?: string;
  onBack: () => void;
  onExitFocus?: () => void;
  onOpenNextPending?: (target: PendingDraftTarget) => void;
  onPrev?: () => void;
  onNext?: () => void;
  onRefresh: () => void;
}) {
  const queryClient = useQueryClient();
  const thread = detail.thread;
  const messages = detail.messages;
  const [actionReceipt, setActionReceipt] = useState<{
    kind: 'sent' | 'approved' | 'rejected';
    draftId?: number;
  } | null>(null);

  const requestedRawDraft = requestedDraftId
    ? detail.drafts?.find((d) => d.id === requestedDraftId)
    : undefined;
  const requestedActiveDraft =
    requestedRawDraft && requestedRawDraft.approval_status !== 'rejected'
      ? requestedRawDraft
      : undefined;
  const staleRequestedDraft =
    !actionReceipt &&
    requestedDraftId !== undefined &&
    !requestedActiveDraft &&
    detail.requested_draft &&
    detail.requested_draft.id === requestedDraftId &&
    detail.requested_draft.state !== 'active'
      ? detail.requested_draft
      : null;

  const activeDraft: InboxDraftItem | undefined =
    thread.status !== 'closed' && thread.status !== 'spam'
      ? staleRequestedDraft
        ? undefined
        : (requestedActiveDraft ?? detail.drafts?.[0])
      : undefined;
  const isTelegramThread = thread.channel === 'telegram';
  const needsApproval = Boolean(activeDraft && activeDraft.approval_status !== 'rejected');
  const safetyFlags = activeDraft?.safety_flags ?? [];
  const takeoverActive = Boolean(
    thread.human_takeover_until && Date.parse(thread.human_takeover_until) > Date.now(),
  );

  const lastInboundMessage = useMemo(
    () => [...messages].reverse().find((m) => m.direction === 'inbound'),
    [messages],
  );

  const counterpartyEmail = useMemo(() => {
    if (lastInboundMessage?.from_email) return lastInboundMessage.from_email;
    const ext = thread.participant_emails.find(
      (e) =>
        !e.toLowerCase().endsWith(`@${site.domain.toLowerCase()}`) &&
        !e.toLowerCase().endsWith('@arcops.cc'),
    );
    return ext ?? thread.participant_emails[0] ?? '';
  }, [lastInboundMessage, site.domain, thread.participant_emails]);

  const counterpartyHandle = useMemo(
    () =>
      lastInboundMessage?.sender_handle ||
      formatTelegramHandle(thread.tg_username, thread.tg_user_id),
    [lastInboundMessage?.sender_handle, thread.tg_user_id, thread.tg_username],
  );

  const counterpartyDisplay = useMemo(() => {
    const name = lastInboundMessage?.from_name?.trim();
    if (counterpartyEmail) {
      if (name && name.toLowerCase() !== counterpartyEmail.toLowerCase()) {
        return `${name} (${counterpartyEmail})`;
      }
      return counterpartyEmail;
    }
    if (name && counterpartyHandle && !name.includes(counterpartyHandle)) {
      return `${name} (${counterpartyHandle})`;
    }
    return name || counterpartyHandle || (isTelegramThread ? 'Telegram user' : 'customer');
  }, [counterpartyEmail, counterpartyHandle, isTelegramThread, lastInboundMessage]);

  const senderDomain = counterpartyEmail.includes('@')
    ? `@${counterpartyEmail.split('@')[1]!.toLowerCase()}`
    : null;

  const defaultDraftBody = activeDraft?.body_text ?? '';
  const defaultInvestigation = activeDraft?.investigation_summary ?? '';

  const [draftText, setDraftText] = useState(needsApproval ? defaultDraftBody : '');
  const [mailSelectionRange, setMailSelectionRange] = useState<{
    start: number;
    end: number;
  } | null>(null);
  const [investigationText, setInvestigationText] = useState(
    needsApproval ? defaultInvestigation : '',
  );
  const [composerOpen, setComposerOpen] = useState(needsApproval);
  const [showAllMessages, setShowAllMessages] = useState(!focusDraftMode);
  const [showFocusDetails, setShowFocusDetails] = useState(!focusDraftMode);
  const prevDraftIdRef = useRef<number | undefined>(activeDraft?.id);
  const composerCardRef = useRef<HTMLDivElement | null>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const focusedDraftKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if ((!focusDraftMode && requestedDraftId === undefined) || !activeDraft?.id || !composerOpen) {
      return;
    }
    const focusKey = `${thread.id}:${activeDraft.id}`;
    if (focusedDraftKeyRef.current === focusKey) return;
    focusedDraftKeyRef.current = focusKey;
    window.requestAnimationFrame(() => {
      composerCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      composerTextareaRef.current?.focus({ preventScroll: true });
    });
  }, [activeDraft?.id, composerOpen, focusDraftMode, requestedDraftId, thread.id]);

  useEffect(() => {
    const prevId = prevDraftIdRef.current;
    const nextId = activeDraft?.id;
    prevDraftIdRef.current = nextId;
    if (nextId !== undefined && nextId !== prevId) {
      setDraftText(activeDraft?.body_text ?? '');
      setInvestigationText(activeDraft?.investigation_summary ?? '');
      setComposerOpen(true);
    } else if (prevId !== undefined && nextId === undefined) {
      setComposerOpen(false);
      setDraftText('');
      setInvestigationText('');
    }
  }, [activeDraft?.body_text, activeDraft?.id, activeDraft?.investigation_summary]);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState('');
  const [copiedEmail, setCopiedEmail] = useState(false);
  const [replyAttachments, setReplyAttachments] = useState<File[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dossier = detail.customer_dossier ?? null;

  const customerContextQuery = useQuery({
    ...inboxCustomerContextQueryOptions(workspaceId, site.id, thread.id),
    enabled: Boolean(workspaceId && site.id > 0 && thread.id > 0),
  });
  const customerContext = customerContextQuery.data ?? null;

  const agentRuntimesQuery = useQuery({
    ...siteAgentRuntimesQueryOptions(workspaceId, site.id),
    enabled: Boolean(workspaceId && site.id > 0),
    refetchInterval: 15_000,
  });
  const factsQuery = useQuery({
    ...siteFactsQueryOptions(workspaceId, site.id),
    enabled: Boolean(workspaceId && site.id > 0),
  });
  const draftJobsQuery = useQuery({
    ...inboxThreadDraftJobsQueryOptions(workspaceId, site.id, thread.id),
    enabled: Boolean(workspaceId && site.id > 0 && thread.id > 0),
    refetchInterval: (query) => {
      const jobs = query.state.data?.jobs ?? [];
      const hasActive = jobs.some(
        (j) => j.status === 'queued' || j.status === 'claimed' || j.status === 'running',
      );
      return hasActive ? 2500 : false;
    },
  });

  const onlineRuntimes = useMemo(
    () => (agentRuntimesQuery.data?.runtimes ?? []).filter((r) => r.is_online),
    [agentRuntimesQuery.data?.runtimes],
  );
  const latestDraftJob: InboxDraftJob | undefined = draftJobsQuery.data?.jobs?.[0];
  const prevJobStatusRef = useRef<string | undefined>(latestDraftJob?.status);

  useEffect(() => {
    const prev = prevJobStatusRef.current;
    const next = latestDraftJob?.status;
    prevJobStatusRef.current = next;
    if (next === 'completed' && prev && prev !== 'completed') {
      void Promise.all([
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'inbox', 'thread', thread.id],
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'inbox'],
        }),
      ]);
      onRefresh();
    }
  }, [latestDraftJob?.status, onRefresh, queryClient, thread.id, workspaceId]);

  const enqueueLocalDraftJob = useMutation({
    mutationFn: () =>
      apiFetch<{ job: InboxDraftJob; reused: boolean }>(
        `/api/sites/${site.id}/inbox/threads/${thread.id}/draft-job`,
        {
          method: 'POST',
          body: JSON.stringify({}),
        },
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: inboxThreadDraftJobsQueryOptions(workspaceId, site.id, thread.id).queryKey,
      });
    },
  });

  const [linkIdentifierInput, setLinkIdentifierInput] = useState('');
  const [mintedLinkToken, setMintedLinkToken] = useState<TelegramLinkTokenResponse | null>(null);
  const [copiedLinkToken, setCopiedLinkToken] = useState(false);

  const mintTelegramLink = useMutation({
    mutationFn: (rawIdentifier: string) => {
      const trimmed = rawIdentifier.trim();
      const body = trimmed.includes('@')
        ? { email: trimmed }
        : /^\d+$/.test(trimmed)
          ? { product_user_id: Number(trimmed) }
          : { user_id: trimmed };
      return apiFetch<TelegramLinkTokenResponse>(`/api/sites/${site.id}/telegram/link-token`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
    },
    onSuccess: (data) => {
      setMintedLinkToken(data);
      setCopiedLinkToken(false);
    },
  });

  useEffect(() => {
    setReplyAttachments([]);
    setLinkIdentifierInput('');
    setMintedLinkToken(null);
    setCopiedLinkToken(false);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [thread.id]);

  const totalAttachmentBytes = useMemo(
    () => replyAttachments.reduce((sum, file) => sum + file.size, 0),
    [replyAttachments],
  );
  const exceedsCloudflareAttachmentLimit =
    isCloudflareSend && totalAttachmentBytes > CLOUDFLARE_RAW_ATTACHMENT_WARN_BYTES;

  const handleAttachmentSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (selected.length === 0) return;
    setErrorBanner('');
    if (selected.some((file) => file.size === 0)) {
      setErrorBanner('Empty files (0 bytes) cannot be attached.');
      return;
    }
    const nextFiles = [...replyAttachments, ...selected];
    if (nextFiles.length > MAX_REPLY_ATTACHMENT_COUNT) {
      setErrorBanner(`You can attach at most ${MAX_REPLY_ATTACHMENT_COUNT} files per reply.`);
      return;
    }
    const nextTotalBytes = nextFiles.reduce((sum, file) => sum + file.size, 0);
    if (nextTotalBytes > MAX_REPLY_ATTACHMENT_BYTES) {
      setErrorBanner('Attachments exceed the 20 MB total limit.');
      return;
    }
    setReplyAttachments(nextFiles);
  };

  const removeReplyAttachment = (indexToRemove: number) => {
    setReplyAttachments((prev) => prev.filter((_, idx) => idx !== indexToRemove));
    setErrorBanner('');
  };

  const isSafetyBlocked = Boolean(
    activeDraft &&
    isPublicGroupDraftSafetyBlocked(thread, activeDraft) &&
    draftText.trim() === defaultDraftBody.trim(),
  );

  const approveAndSend = async (bodyToSend: string, sendNow = true) => {
    const trimmedBody = bodyToSend.trim();
    if (!trimmedBody || busyAction) return;
    setBusyAction(sendNow ? 'approve' : 'approve_only');
    setErrorBanner('');
    try {
      let url: string;
      let requestInit: RequestInit;
      if (activeDraft?.id && replyAttachments.length === 0) {
        url = `/api/sites/${site.id}/inbox/threads/${thread.id}/drafts/${activeDraft.id}/approve`;
        requestInit = {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ body_text: trimmedBody, send: sendNow }),
        };
      } else if (activeDraft?.id) {
        url = `/api/sites/${site.id}/inbox/threads/${thread.id}/drafts`;
        const formData = new FormData();
        formData.append('action', 'approve');
        formData.append('draftId', String(activeDraft.id));
        formData.append('body_text', trimmedBody);
        for (const file of replyAttachments) {
          formData.append('attachments', file);
        }
        requestInit = { method: 'POST', credentials: 'include', body: formData };
      } else {
        url = `/api/sites/${site.id}/inbox/threads/${thread.id}/reply`;
        if (replyAttachments.length > 0) {
          const formData = new FormData();
          formData.append('body', trimmedBody);
          for (const file of replyAttachments) {
            formData.append('attachments', file);
          }
          requestInit = { method: 'POST', credentials: 'include', body: formData };
        } else {
          requestInit = {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ body: trimmedBody }),
          };
        }
      }
      await fetch(url, requestInit).then((res) =>
        readJson<{ ok: boolean; messageId?: number }>(res),
      );

      if (sendNow) {
        setComposerOpen(false);
        setDraftText('');
        setInvestigationText('');
        setReplyAttachments([]);
        if (fileInputRef.current) fileInputRef.current.value = '';
      }
      setActionReceipt({
        kind: sendNow ? 'sent' : 'approved',
        draftId: activeDraft?.id,
      });
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'inbox', 'thread', thread.id],
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'inbox'],
        }),
      ]);
      onRefresh();
    } catch (err) {
      setErrorBanner(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const rejectActiveDraft = async () => {
    if (!activeDraft?.id || busyAction) return;
    setBusyAction('reject');
    setErrorBanner('');
    try {
      await fetch(
        `/api/sites/${site.id}/inbox/threads/${thread.id}/drafts/${activeDraft.id}/reject`,
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
      ).then((res) => readJson<{ ok: boolean }>(res));

      setComposerOpen(false);
      setDraftText('');
      setInvestigationText('');
      setActionReceipt({
        kind: 'rejected',
        draftId: activeDraft.id,
      });
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'inbox', 'thread', thread.id],
        }),
        queryClient.invalidateQueries({
          queryKey: ['workspace', workspaceId, 'inbox'],
        }),
      ]);
      onRefresh();
    } catch (err) {
      setErrorBanner(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const blockSenderOrDomain = async (pattern: string) => {
    if (!pattern || busyAction) return;
    setBusyAction('block');
    setErrorBanner('');
    try {
      await fetch(`/api/sites/${site.id}/inbox/blocklist`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'block', pattern, markExistingSpam: true }),
      }).then((res) => readJson<unknown>(res));
      await queryClient.invalidateQueries({ queryKey: ['site', site.id, 'inbox', 'blocklist'] });
      onRefresh();
      onBack();
    } catch (err) {
      setErrorBanner(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <section className={`mika-gmail-detail-stage${focusDraftMode ? ' is-focus-draft' : ''}`}>
      {focusDraftMode ? (
        <header className="mika-draft-focus-bar">
          <div className="mika-draft-focus-bar-meta">
            <span className="mika-draft-focus-bar-site">{site.domain}</span>
            <span
              className="mika-gmail-product-chip"
              style={
                isTelegramThread
                  ? thread.visibility === 'public_group'
                    ? { background: '#fef3c7', color: '#92400e', fontWeight: 600 }
                    : { background: '#eff6ff', color: '#1d4ed8', fontWeight: 600 }
                  : { background: '#f1f5f9', color: '#475569', fontWeight: 550 }
              }
            >
              {channelBadgeLabel(thread.channel, thread.visibility)}
            </span>
            <span style={{ fontSize: '0.8rem', color: '#475569' }}>{counterpartyDisplay}</span>
          </div>
          {onExitFocus && (
            <button type="button" className="mika-draft-focus-exit-btn" onClick={onExitFocus}>
              <ArrowLeftIcon size={14} />
              <span>Open full Inbox</span>
            </button>
          )}
        </header>
      ) : (
        /* Top Action & Prev/Next Bar (Gmail Detail Toolbar Style) */
        <header className="mika-gmail-detail-topbar">
          <div className="mika-gmail-detail-left">
            <button type="button" className="mika-gmail-back-btn" onClick={onBack}>
              <ArrowLeftIcon size={16} />
              <span>Back</span>
            </button>

            {counterpartyEmail && (
              <Menu.Root>
                <Menu.Trigger
                  className="mika-mail-quiet-action"
                  disabled={busyAction !== null}
                  title="Block sender or domain"
                >
                  <ProhibitIcon size={14} />
                  <span>Block / Spam</span>
                </Menu.Trigger>
                <Menu.Portal>
                  <Menu.Positioner
                    className="inbox-action-menu-positioner"
                    side="bottom"
                    align="start"
                    sideOffset={6}
                  >
                    <Menu.Popup className="inbox-action-menu">
                      <Menu.Item
                        className="inbox-action-menu-item"
                        onClick={() => void blockSenderOrDomain(counterpartyEmail)}
                      >
                        <span>Block {counterpartyEmail}</span>
                        <small>Move to Spam &amp; block future emails</small>
                      </Menu.Item>
                      {senderDomain && (
                        <Menu.Item
                          className="inbox-action-menu-item"
                          onClick={() => void blockSenderOrDomain(senderDomain)}
                        >
                          <span>Block {senderDomain}</span>
                          <small>Block all emails from this domain</small>
                        </Menu.Item>
                      )}
                    </Menu.Popup>
                  </Menu.Positioner>
                </Menu.Portal>
              </Menu.Root>
            )}
          </div>

          <div className="mika-gmail-detail-right">
            {positionLabel && <span className="mika-gmail-range-label">{positionLabel}</span>}
            <button
              type="button"
              className="mika-mail-icon-btn"
              disabled={!onPrev}
              onClick={onPrev}
              aria-label="Newer conversation"
              title="Newer conversation"
            >
              <CaretLeftIcon size={15} />
            </button>
            <button
              type="button"
              className="mika-mail-icon-btn"
              disabled={!onNext}
              onClick={onNext}
              aria-label="Older conversation"
              title="Older conversation"
            >
              <CaretRightIcon size={15} />
            </button>
          </div>
        </header>
      )}

      {errorBanner && (
        <div className="mika-mail-error-banner" role="alert">
          <span>{errorBanner}</span>
          <button type="button" onClick={() => setErrorBanner('')}>
            <XIcon size={13} />
          </button>
        </div>
      )}

      {/* Scrollable Editorial Thread Content (Full-Width Header & Sender Bars, Comfortable Body Measure) */}
      <div className="mika-gmail-detail-scroll">
        <div className="mika-gmail-detail-container">
          {/* Gmail-Style Subject Row (Indented 48px to align with Sender Name & Body) */}
          <div className="mika-gmail-subject-header">
            <div className="mika-gmail-subject-top">
              <h1>{thread.subject || '(no subject)'}</h1>
              <span
                className="mika-gmail-product-chip"
                style={
                  isTelegramThread
                    ? thread.visibility === 'public_group'
                      ? { background: '#fef3c7', color: '#92400e', fontWeight: 600 }
                      : { background: '#eff6ff', color: '#1d4ed8', fontWeight: 600 }
                    : { background: '#f1f5f9', color: '#475569', fontWeight: 550 }
                }
              >
                {channelBadgeLabel(thread.channel, thread.visibility)}
              </span>
              {counterpartyHandle && (
                <span
                  className="mika-gmail-product-chip"
                  style={{ background: '#f8fafc', color: '#334155' }}
                >
                  {counterpartyHandle}
                </span>
              )}
              <span className={`mika-gmail-thread-badge${needsApproval ? ' is-draft' : ''}`}>
                {activeDraft ? draftApprovalLabel(activeDraft.approval_status) : 'Inbox'}
              </span>
              {(() => {
                const badge = classificationBadgeMeta(thread.classification, thread.status);
                if (!badge) return null;
                return (
                  <span
                    className="mika-gmail-product-chip"
                    style={{
                      background: badge.background,
                      color: badge.color,
                      fontWeight: 600,
                    }}
                    title={thread.classification_reason ?? badge.label}
                  >
                    {badge.label}
                  </span>
                );
              })()}
              {takeoverActive && thread.human_takeover_until && (
                <span
                  className="mika-gmail-product-chip"
                  style={{ background: '#ecfdf5', color: '#047857', fontWeight: 600 }}
                  title="Bot auto-replies paused during admin human takeover"
                >
                  Human takeover until {formatDateTime(thread.human_takeover_until)}
                </span>
              )}
              <span
                className="mika-gmail-product-chip"
                style={
                  onlineRuntimes.length > 0
                    ? { background: '#ecfdf5', color: '#047857', fontWeight: 600 }
                    : { background: '#f1f5f9', color: '#475569' }
                }
                title={
                  onlineRuntimes.length > 0
                    ? onlineRuntimes.map((r) => `${r.machine_name} (${r.runtime_uid})`).join(', ')
                    : 'Start arcops daemon with an agent_runtime token to process local draft jobs'
                }
              >
                {onlineRuntimes.length > 0
                  ? `Local agent online: ${onlineRuntimes.map((r) => r.machine_name).join(', ')}`
                  : 'Local agent offline'}
              </span>
              {factsQuery.data?.has_stale_policies && (
                <span
                  className="mika-gmail-product-chip"
                  style={{ background: '#fef3c7', color: '#92400e', fontWeight: 600 }}
                  title="One or more Product Fact Sheet policies have passed their stale_after review date"
                >
                  Fact Sheet stale policy
                </span>
              )}
            </div>

            {focusDraftMode && (
              <button
                type="button"
                className="mika-draft-earlier-toggle"
                onClick={() => setShowFocusDetails((v) => !v)}
              >
                <span>
                  {showFocusDetails ? 'Hide customer details' : 'Customer details & tools'}
                </span>
              </button>
            )}

            {(!focusDraftMode || showFocusDetails) && (
              <>
                <div
                  style={{
                    marginTop: 10,
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    gap: 8,
                    fontSize: '0.78rem',
                  }}
                >
                  <button
                    type="button"
                    className="mika-gmail-reply-pill-btn"
                    disabled={
                      enqueueLocalDraftJob.isPending ||
                      latestDraftJob?.status === 'queued' ||
                      latestDraftJob?.status === 'claimed' ||
                      latestDraftJob?.status === 'running'
                    }
                    onClick={() => enqueueLocalDraftJob.mutate()}
                  >
                    <LightningIcon size={14} weight="bold" />
                    <span>
                      {enqueueLocalDraftJob.isPending
                        ? 'Queuing local agent…'
                        : latestDraftJob?.status === 'queued' ||
                            latestDraftJob?.status === 'claimed' ||
                            latestDraftJob?.status === 'running'
                          ? `Local agent: ${latestDraftJob.status}…`
                          : 'Draft with Local Agent'}
                    </span>
                  </button>
                  {latestDraftJob && (
                    <span style={{ color: '#475569' }}>
                      Job <code>{latestDraftJob.job_uid}</code> · status{' '}
                      <strong>{latestDraftJob.status}</strong>
                      {latestDraftJob.claimed_by_runtime_uid
                        ? ` (${latestDraftJob.claimed_by_runtime_uid})`
                        : ''}
                      {latestDraftJob.error_message ? ` — ${latestDraftJob.error_message}` : ''}
                    </span>
                  )}
                  {enqueueLocalDraftJob.isError && (
                    <span style={{ color: '#b91c1c' }}>
                      {enqueueLocalDraftJob.error instanceof Error
                        ? enqueueLocalDraftJob.error.message
                        : 'Could not enqueue local agent draft job.'}
                    </span>
                  )}
                </div>

                {latestDraftJob?.log_tail && (
                  <pre
                    style={{
                      marginTop: 8,
                      padding: '8px 10px',
                      borderRadius: 8,
                      background: '#0f172a',
                      color: '#e2e8f0',
                      fontSize: '0.72rem',
                      maxHeight: 140,
                      overflow: 'auto',
                      whiteSpace: 'pre-wrap',
                    }}
                  >
                    {latestDraftJob.log_tail}
                  </pre>
                )}

                {thread.decision?.status === 'completed' && (
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      gap: 6,
                      marginTop: 8,
                    }}
                  >
                    <span style={{ fontSize: '0.72rem', color: '#64748b' }}>Decision 2:</span>
                    {decisionPillsMeta(thread.decision).map((pill) => (
                      <span
                        key={pill.label}
                        className="mika-gmail-product-chip"
                        style={{
                          background: pill.background,
                          color: pill.color,
                          fontWeight: 600,
                        }}
                        title={pill.title ?? pill.label}
                      >
                        {pill.label}
                      </span>
                    ))}
                    {typeof thread.decision.intent_confidence === 'number' && (
                      <span style={{ fontSize: '0.72rem', color: '#64748b' }}>
                        {Math.round(thread.decision.intent_confidence * 100)}% conf
                      </span>
                    )}
                    {thread.decision.profile === 'lead_gen' &&
                      thread.decision.intent === 'buyer_rfq' &&
                      Number(thread.decision.signals?.missing_files_or_cad) >= 0.65 && (
                        <span style={{ fontSize: '0.72rem', color: '#b45309' }}>
                          Missing CAD/files
                        </span>
                      )}
                    {thread.decision.profile === 'lead_gen' &&
                      thread.decision.intent === 'buyer_rfq' &&
                      Number(thread.decision.signals?.missing_quantity_or_material) >= 0.65 && (
                        <span style={{ fontSize: '0.72rem', color: '#b45309' }}>
                          Missing qty/material
                        </span>
                      )}
                  </div>
                )}

                {thread.classification === 'phishing' && (
                  <div
                    role="alert"
                    style={{
                      marginTop: 12,
                      padding: '10px 14px',
                      borderRadius: 10,
                      background: '#fef2f2',
                      border: '1px solid #fecaca',
                      color: '#991b1b',
                      fontSize: '0.78rem',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                    }}
                  >
                    <WarningCircleIcon size={16} weight="bold" style={{ flex: 'none' }} />
                    <div>
                      <strong>Suspected phishing email</strong>
                      {
                        ' — Do not click links, download attachments, or reply with sensitive information.'
                      }
                      {thread.classification_reason ? (
                        <span style={{ color: '#b91c1c' }}> ({thread.classification_reason})</span>
                      ) : null}
                    </div>
                  </div>
                )}

                {isTelegramThread && customerContext && customerContext.tg_verified === false && (
                  <div
                    style={{
                      marginTop: 12,
                      padding: '12px 16px',
                      borderRadius: 12,
                      background: '#fffbeb',
                      border: '1px solid #fde68a',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                      fontSize: '0.78rem',
                      color: '#78350f',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 8,
                      }}
                    >
                      <strong style={{ color: '#92400e', fontWeight: 600 }}>
                        Unverified Telegram user
                        {counterpartyHandle ? ` · ${counterpartyHandle}` : ''}
                      </strong>
                      <span style={{ fontSize: '0.74rem' }}>
                        Customer billing & history stay hidden until verified via single-use deep
                        link.
                      </span>
                    </div>
                    <form
                      onSubmit={(event) => {
                        event.preventDefault();
                        if (!linkIdentifierInput.trim() || mintTelegramLink.isPending) return;
                        mintTelegramLink.mutate(linkIdentifierInput);
                      }}
                      style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}
                    >
                      <input
                        type="text"
                        value={linkIdentifierInput}
                        onChange={(event) => setLinkIdentifierInput(event.target.value)}
                        placeholder="Customer email or product user ID"
                        style={{
                          flex: '1 1 220px',
                          minWidth: 180,
                          padding: '6px 10px',
                          borderRadius: 8,
                          border: '1px solid rgba(146, 64, 14, 0.25)',
                          background: '#ffffff',
                          color: '#0f172a',
                          fontSize: '0.78rem',
                        }}
                      />
                      <button
                        type="submit"
                        disabled={!linkIdentifierInput.trim() || mintTelegramLink.isPending}
                        className="mika-gmail-reply-pill-btn"
                      >
                        {mintTelegramLink.isPending ? 'Generating…' : 'Generate verification link'}
                      </button>
                    </form>
                    {mintTelegramLink.isError && (
                      <span style={{ color: '#b91c1c', fontSize: '0.75rem' }}>
                        {mintTelegramLink.error instanceof Error
                          ? mintTelegramLink.error.message
                          : 'Could not mint verification link.'}
                      </span>
                    )}
                    {mintedLinkToken && (
                      <div
                        style={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          alignItems: 'center',
                          gap: 8,
                          padding: '8px 10px',
                          borderRadius: 8,
                          background: '#ffffff',
                          border: '1px solid rgba(146, 64, 14, 0.18)',
                        }}
                      >
                        <code
                          style={{ fontSize: '0.74rem', color: '#0f172a', wordBreak: 'break-all' }}
                        >
                          {mintedLinkToken.deep_link_url || mintedLinkToken.start_command}
                        </code>
                        <button
                          type="button"
                          className="mika-gmail-back-btn"
                          onClick={() => {
                            const value =
                              mintedLinkToken.deep_link_url || mintedLinkToken.start_command;
                            void navigator.clipboard?.writeText(value);
                            setCopiedLinkToken(true);
                            window.setTimeout(() => setCopiedLinkToken(false), 1500);
                          }}
                        >
                          {copiedLinkToken ? 'Copied' : 'Copy link'}
                        </button>
                        <button
                          type="button"
                          className="mika-gmail-reply-pill-btn"
                          onClick={() => {
                            const value =
                              mintedLinkToken.deep_link_url || mintedLinkToken.start_command;
                            setDraftText((prev) =>
                              prev.trim()
                                ? `${prev.trim()}\n\nVerify your account here: ${value}`
                                : `Please verify your account using this one-time link: ${value}`,
                            );
                            setComposerOpen(true);
                          }}
                        >
                          Insert into reply
                        </button>
                      </div>
                    )}
                  </div>
                )}

                {isTelegramThread &&
                  customerContext &&
                  customerContext.tg_verified === true &&
                  !dossier && (
                    <div
                      style={{
                        marginTop: 12,
                        padding: '12px 16px',
                        borderRadius: 12,
                        background: '#f8fafc',
                        border: '1px solid rgba(15, 23, 42, 0.06)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 8,
                        fontSize: '0.78rem',
                        color: '#334155',
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          alignItems: 'center',
                          gap: '8px 16px',
                        }}
                      >
                        <strong style={{ color: '#0f172a', fontWeight: 600 }}>
                          Customer 360 ·{' '}
                          {customerContext.counterparty_email ||
                            counterpartyHandle ||
                            `User #${customerContext.product_user_id ?? '?'}`}
                        </strong>
                        <span
                          style={{
                            padding: '2px 8px',
                            borderRadius: 999,
                            background: '#ecfdf5',
                            color: '#047857',
                            fontWeight: 600,
                          }}
                        >
                          TG Verified
                        </span>
                        {customerContext.stripe.matched ? (
                          <span
                            style={{
                              padding: '2px 8px',
                              borderRadius: 999,
                              background:
                                (customerContext.stripe.lifetime_net_cents ?? 0) > 0
                                  ? '#ecfdf5'
                                  : 'rgba(15,23,42,0.05)',
                              color:
                                (customerContext.stripe.lifetime_net_cents ?? 0) > 0
                                  ? '#047857'
                                  : '#475569',
                              fontWeight: 600,
                            }}
                          >
                            LTV $
                            {((customerContext.stripe.lifetime_net_cents ?? 0) / 100).toFixed(2)}
                            {(customerContext.stripe.lifetime_refund_cents ?? 0) > 0
                              ? ` · refunded $${((customerContext.stripe.lifetime_refund_cents ?? 0) / 100).toFixed(2)}`
                              : ''}
                          </span>
                        ) : (
                          <span style={{ color: '#64748b' }}>No billing records yet</span>
                        )}
                        {customerContext.stripe.subscription && (
                          <span
                            style={{
                              padding: '2px 8px',
                              borderRadius: 999,
                              background: '#eff6ff',
                              color: '#1d4ed8',
                              fontWeight: 500,
                            }}
                          >
                            Subscription: {customerContext.stripe.subscription.status}
                            {customerContext.stripe.subscription.mrr_cents != null
                              ? ` ($${(customerContext.stripe.subscription.mrr_cents / 100).toFixed(2)}/mo)`
                              : ''}
                          </span>
                        )}
                        {(customerContext.attribution?.last?.source ||
                          customerContext.attribution?.last?.referrer ||
                          customerContext.attribution?.first?.source) && (
                          <span style={{ color: '#64748b' }}>
                            Source:{' '}
                            {customerContext.attribution?.last?.source ||
                              customerContext.attribution?.last?.referrer ||
                              customerContext.attribution?.first?.source}
                          </span>
                        )}
                      </div>
                      {customerContext.other_threads.length > 0 && (
                        <div
                          style={{
                            display: 'flex',
                            flexWrap: 'wrap',
                            alignItems: 'center',
                            gap: 8,
                          }}
                        >
                          {customerContext.other_threads.map((rt) => (
                            <span
                              key={rt.id}
                              style={{
                                padding: '2px 8px',
                                borderRadius: 6,
                                background: '#ffffff',
                                border: '1px solid rgba(15, 23, 42, 0.08)',
                                fontSize: '0.73rem',
                                color: '#0f172a',
                              }}
                            >
                              {rt.channel === 'telegram' ? 'TG' : 'Mail'} #{rt.id}:{' '}
                              {rt.subject || '(no subject)'} ({rt.status})
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                {dossier && !(isTelegramThread && customerContext?.tg_verified === false) && (
                  <div
                    style={{
                      marginTop: 12,
                      padding: '12px 16px',
                      borderRadius: 12,
                      background: '#f8fafc',
                      border: '1px solid rgba(15, 23, 42, 0.06)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 8,
                      fontSize: '0.78rem',
                      color: '#334155',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        gap: '8px 16px',
                      }}
                    >
                      <strong style={{ color: '#0f172a', fontWeight: 600 }}>
                        Customer 360 · {dossier.email}
                      </strong>
                      <span
                        style={{
                          padding: '2px 8px',
                          borderRadius: 999,
                          background:
                            dossier.revenue.netRevenueCents > 0 ? '#ecfdf5' : 'rgba(15,23,42,0.05)',
                          color: dossier.revenue.netRevenueCents > 0 ? '#047857' : '#475569',
                          fontWeight: 600,
                        }}
                      >
                        LTV ${(dossier.revenue.netRevenueCents / 100).toFixed(2)} (
                        {dossier.revenue.chargeCount} charges
                        {dossier.revenue.refundedCents > 0
                          ? ` · refunded $${(dossier.revenue.refundedCents / 100).toFixed(2)}`
                          : ''}
                        )
                      </span>
                      {dossier.revenue.subscription && (
                        <span
                          style={{
                            padding: '2px 8px',
                            borderRadius: 999,
                            background: '#eff6ff',
                            color: '#1d4ed8',
                            fontWeight: 500,
                          }}
                        >
                          Subscription: {dossier.revenue.subscription.status}
                        </span>
                      )}
                      <span>
                        {dossier.analytics.totalSessions} sessions ·{' '}
                        {dossier.analytics.totalPageViews} pageviews
                      </span>
                      {(dossier.analytics.country || dossier.analytics.device) && (
                        <span style={{ color: '#64748b' }}>
                          {[
                            dossier.analytics.city,
                            dossier.analytics.country,
                            dossier.analytics.device,
                          ]
                            .filter(Boolean)
                            .join(' · ')}
                        </span>
                      )}
                      {(dossier.analytics.acquisition.utmSource ||
                        dossier.analytics.acquisition.referrerDomain) && (
                        <span style={{ color: '#64748b' }}>
                          Source:{' '}
                          {dossier.analytics.acquisition.utmSource ||
                            dossier.analytics.acquisition.referrerDomain}
                        </span>
                      )}
                    </div>

                    {dossier.analytics.recentPages.length > 0 && (
                      <div
                        style={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          alignItems: 'center',
                          gap: 6,
                        }}
                      >
                        <span style={{ color: '#64748b', fontSize: '0.73rem' }}>Recent pages:</span>
                        {dossier.analytics.recentPages.slice(0, 6).map((p, idx) => (
                          <code
                            key={`${p.pathname}-${idx}`}
                            style={{
                              padding: '1px 6px',
                              borderRadius: 6,
                              background: '#ffffff',
                              border: '1px solid rgba(15, 23, 42, 0.07)',
                              fontSize: '0.72rem',
                              color: '#334155',
                            }}
                          >
                            {p.pathname}
                          </code>
                        ))}
                      </div>
                    )}

                    {(dossier.relatedThreads.length > 0 || dossier.linkedTasks.length > 0) && (
                      <div
                        style={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          alignItems: 'center',
                          gap: 8,
                        }}
                      >
                        {dossier.relatedThreads.map((rt) => (
                          <span
                            key={rt.id}
                            style={{
                              padding: '2px 8px',
                              borderRadius: 6,
                              background: '#ffffff',
                              border: '1px solid rgba(15, 23, 42, 0.08)',
                              fontSize: '0.73rem',
                              color: '#0f172a',
                            }}
                          >
                            Mail #{rt.id}: {rt.subject || '(no subject)'} ({rt.status})
                          </span>
                        ))}
                        {dossier.linkedTasks.map((lt) => (
                          <span
                            key={lt.uid}
                            style={{
                              padding: '2px 8px',
                              borderRadius: 6,
                              background: '#fef3c7',
                              color: '#92400e',
                              fontSize: '0.73rem',
                              fontWeight: 500,
                            }}
                          >
                            {lt.taskKey ? `${lt.taskKey} · ` : 'Task · '}
                            {lt.title} ({lt.status})
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>

          <div className="mika-mail-timeline">
            {focusDraftMode && !showAllMessages && messages.length > 3 && (
              <button
                type="button"
                className="mika-draft-earlier-toggle"
                onClick={() => setShowAllMessages(true)}
              >
                <span>Show {messages.length - 3} earlier message(s)</span>
              </button>
            )}
            {(focusDraftMode && !showAllMessages && messages.length > 3
              ? messages.slice(-3)
              : messages
            ).map((message) => (
              <MailMessageItem
                key={message.id}
                workspaceId={workspaceId}
                siteId={site.id}
                siteDomain={site.domain}
                threadChannel={thread.channel}
                threadVisibility={thread.visibility}
                message={message}
              />
            ))}

            {actionReceipt && (
              <div className="mika-draft-readonly-receipt is-success" role="status">
                <div>
                  <strong>
                    {actionReceipt.kind === 'sent'
                      ? 'Reply sent'
                      : actionReceipt.kind === 'approved'
                        ? 'Draft approved'
                        : 'Draft rejected'}
                  </strong>
                  {actionReceipt.draftId ? ` · Draft #${actionReceipt.draftId}` : ''}
                </div>
                <div className="mika-draft-readonly-receipt-actions">
                  {nextPendingDraft && onOpenNextPending ? (
                    <button
                      type="button"
                      className="mika-draft-next-btn"
                      onClick={() => onOpenNextPending(nextPendingDraft)}
                    >
                      <span>Next pending draft ({nextPendingDraft.remainingCount} left) →</span>
                    </button>
                  ) : (
                    <>
                      <span>All caught up — no pending drafts left.</span>
                      <button
                        type="button"
                        className="mika-draft-focus-exit-btn"
                        onClick={focusDraftMode && onExitFocus ? onExitFocus : onBack}
                      >
                        <span>Open Inbox</span>
                      </button>
                    </>
                  )}
                </div>
              </div>
            )}

            {staleRequestedDraft && (
              <div className="mika-draft-readonly-receipt" role="status">
                <div>
                  <strong>
                    Draft #{staleRequestedDraft.id}{' '}
                    {staleRequestedDraft.state === 'sent'
                      ? 'was already sent'
                      : staleRequestedDraft.state === 'rejected'
                        ? 'was rejected'
                        : 'is no longer active (superseded by a newer reply or draft)'}
                  </strong>
                  {staleRequestedDraft.approved_by_email ? (
                    <span> · by {staleRequestedDraft.approved_by_email}</span>
                  ) : null}
                  {staleRequestedDraft.sent_at ? (
                    <span> · {formatDateTime(staleRequestedDraft.sent_at)}</span>
                  ) : staleRequestedDraft.approved_at ? (
                    <span> · {formatDateTime(staleRequestedDraft.approved_at)}</span>
                  ) : null}
                </div>
                {staleRequestedDraft.body_text && (
                  <div className="mika-draft-readonly-receipt-body">
                    {staleRequestedDraft.body_text}
                  </div>
                )}
                <div className="mika-draft-readonly-receipt-actions">
                  {nextPendingDraft && onOpenNextPending ? (
                    <button
                      type="button"
                      className="mika-draft-next-btn"
                      onClick={() => onOpenNextPending(nextPendingDraft)}
                    >
                      <span>Next pending draft ({nextPendingDraft.remainingCount} left) →</span>
                    </button>
                  ) : null}
                  {!composerOpen && (
                    <button
                      type="button"
                      className="mika-draft-focus-exit-btn"
                      onClick={() => {
                        setDraftText('');
                        setComposerOpen(true);
                      }}
                    >
                      <span>Write new reply</span>
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Gmail-Native Reply Pill (Screenshot 1) OR Left-Avatar + Full-Width Composer Card (Screenshot 2) */}
            {!composerOpen ? (
              staleRequestedDraft ? null : (
                <div className="mika-gmail-reply-action-row">
                  <button
                    type="button"
                    className="mika-gmail-reply-pill-btn"
                    onClick={() => {
                      setActionReceipt(null);
                      if (!draftText.trim() && needsApproval) {
                        setDraftText(defaultDraftBody);
                      }
                      setComposerOpen(true);
                    }}
                  >
                    <ArrowBendUpLeftIcon size={15} weight="bold" />
                    <span>Reply</span>
                  </button>
                </div>
              )
            ) : (
              <div className="mika-gmail-composer-row">
                <img src={ASSISTANT_AVATAR_URL} alt="Assistant" className="mika-mail-msg-avatar" />

                <div
                  ref={composerCardRef}
                  className={`mika-gmail-composer-card${focusDraftMode ? ' is-focus-draft' : ''}`}
                >
                  {/* Card Top Bar: Recipient on Left + Investigation Note on Right */}
                  <div className="mika-gmail-composer-top">
                    <div className="mika-gmail-composer-recipient">
                      <ArrowBendUpLeftIcon size={14} weight="bold" />
                      <CaretDownIcon
                        size={10}
                        weight="bold"
                        className="mika-gmail-composer-caret"
                      />
                      <span>{counterpartyDisplay}</span>
                    </div>

                    {investigationText && (
                      <div className="mika-gmail-composer-note">
                        <span>{investigationText}</span>
                      </div>
                    )}
                  </div>

                  {/* Card Middle: Safety Flag Banner + Borderless Editor or Shimmer */}
                  {safetyFlags.length > 0 && (
                    <div
                      role="alert"
                      style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        gap: 8,
                        margin: '0 16px 8px',
                        padding: '10px 12px',
                        borderRadius: 10,
                        background: thread.visibility === 'public_group' ? '#fef2f2' : '#fffbeb',
                        border:
                          thread.visibility === 'public_group'
                            ? '1px solid #fecaca'
                            : '1px solid #fde68a',
                        color: thread.visibility === 'public_group' ? '#991b1b' : '#92400e',
                        fontSize: '0.78rem',
                        lineHeight: 1.45,
                      }}
                    >
                      <WarningCircleIcon size={16} style={{ flex: 'none', marginTop: 1 }} />
                      <div>
                        <strong>Outbound safety flags detected: {safetyFlags.join(', ')}</strong>
                        <div>
                          {thread.visibility === 'public_group'
                            ? 'One-click approve & send is disabled for this Public Group draft until flagged details are removed.'
                            : 'Review flagged content before sending.'}
                        </div>
                      </div>
                    </div>
                  )}
                  <div className="mika-gmail-composer-body">
                    <textarea
                      ref={composerTextareaRef}
                      aria-label="Draft reply"
                      className="mika-mail-draft-seamless-editor"
                      rows={Math.max(5, (draftText || '').split('\n').length + 1)}
                      value={draftText}
                      placeholder="Write a reply…"
                      onChange={(e) => {
                        setDraftText(e.target.value);
                        setMailSelectionRange(null);
                      }}
                      onKeyDown={(e) => {
                        if (
                          (e.metaKey || e.ctrlKey) &&
                          e.key === 'Enter' &&
                          busyAction === null &&
                          draftText.trim() &&
                          !isSafetyBlocked &&
                          activeDraft?.approval_status !== 'rejected'
                        ) {
                          e.preventDefault();
                          void approveAndSend(draftText, true);
                        }
                      }}
                      onSelect={(e) => {
                        const start = e.currentTarget.selectionStart ?? 0;
                        const end = e.currentTarget.selectionEnd ?? 0;
                        if (end - start >= 6) {
                          setMailSelectionRange({ start, end });
                        } else if (mailSelectionRange) {
                          setMailSelectionRange(null);
                        }
                      }}
                    />
                    <BuiSelectionActions
                      value={draftText}
                      selectionRange={mailSelectionRange}
                      onApplySelection={(nextVal) => setDraftText(nextVal)}
                      onClearSelection={() => setMailSelectionRange(null)}
                    />
                  </div>

                  {replyAttachments.length > 0 && (
                    <div className="mika-mail-composer-attachments">
                      <div className="mika-mail-composer-attachment-list">
                        {replyAttachments.map((file, idx) => (
                          <span
                            key={`${file.name}-${file.size}-${file.lastModified}-${idx}`}
                            className="mika-mail-attachment-chip mika-mail-composer-attachment-chip"
                          >
                            <PaperclipIcon size={12} />
                            <span className="mika-mail-attachment-name" title={file.name}>
                              {file.name}
                            </span>
                            <span className="mika-mail-attachment-size">
                              {formatAttachmentSize(file.size)}
                            </span>
                            <button
                              type="button"
                              className="mika-mail-attachment-remove"
                              disabled={busyAction !== null}
                              onClick={() => removeReplyAttachment(idx)}
                              aria-label={`Remove ${file.name}`}
                              title={`Remove ${file.name}`}
                            >
                              <XIcon size={12} />
                            </button>
                          </span>
                        ))}
                      </div>
                      {exceedsCloudflareAttachmentLimit && (
                        <div className="mika-mail-attachment-warning" role="status">
                          Cloudflare Email caps total encoded email size at 5 MB (about 3.5 MB of
                          raw attachments). Remove or shrink files before sending.
                        </div>
                      )}
                    </div>
                  )}

                  {/* Card Bottom Bar: [Approve & send / Send] + [Approve] + [Reject] + [Attach] + [Revise] */}
                  <div
                    className={`mika-gmail-composer-bottom${focusDraftMode ? ' is-focus-sticky' : ''}`}
                  >
                    <div className="mika-gmail-composer-bottom-left">
                      <button
                        type="button"
                        className="mika-gmail-send-pill-btn"
                        disabled={
                          busyAction !== null ||
                          !draftText.trim() ||
                          isSafetyBlocked ||
                          activeDraft?.approval_status === 'rejected'
                        }
                        title={
                          isSafetyBlocked
                            ? 'Remove flagged public-group PII/details before approving'
                            : undefined
                        }
                        onClick={() => void approveAndSend(draftText, true)}
                      >
                        <span>
                          {busyAction === 'approve'
                            ? 'Sending…'
                            : needsApproval
                              ? 'Approve & send'
                              : 'Send'}
                        </span>
                      </button>

                      {activeDraft && activeDraft.approval_status !== 'rejected' && (
                        <>
                          {activeDraft.approval_status !== 'approved' && (
                            <button
                              type="button"
                              className="mika-mail-secondary-btn"
                              disabled={busyAction !== null || !draftText.trim() || isSafetyBlocked}
                              onClick={() => void approveAndSend(draftText, false)}
                            >
                              {busyAction === 'approve_only' ? 'Approving…' : 'Approve'}
                            </button>
                          )}
                          <button
                            type="button"
                            className="mika-mail-secondary-btn"
                            disabled={busyAction !== null}
                            onClick={() => void rejectActiveDraft()}
                          >
                            {busyAction === 'reject' ? 'Rejecting…' : 'Reject'}
                          </button>
                        </>
                      )}

                      <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        className="mika-mail-composer-file-input"
                        aria-label="Choose attachment files"
                        onChange={handleAttachmentSelect}
                      />
                      <button
                        type="button"
                        className="mika-mail-composer-attach-btn"
                        disabled={busyAction !== null}
                        onClick={() => fileInputRef.current?.click()}
                        aria-label="Attach files"
                        title="Attach files"
                      >
                        <PaperclipIcon size={15} />
                      </button>
                    </div>

                    <button
                      type="button"
                      className="mika-gmail-trash-btn"
                      title="Close reply box"
                      aria-label="Close reply box"
                      onClick={() => setComposerOpen(false)}
                    >
                      <TrashIcon size={15} />
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

/* ─── Editorial Message Block ────────────────────────────────────────── */

function MailMessageItem({
  workspaceId,
  siteId,
  siteDomain,
  threadChannel,
  threadVisibility,
  message,
}: {
  workspaceId: string;
  siteId: number;
  siteDomain: string;
  threadChannel?: InboxThread['channel'];
  threadVisibility?: InboxThread['visibility'];
  message: InboxMessage;
}) {
  const isMikaOutbound = message.direction === 'outbound';
  const bodyQuery = useQuery({
    ...inboxMessageBodyQueryOptions(workspaceId, siteId, message.id),
    enabled: Boolean(workspaceId),
  });

  const body: InboxMessageBody | null = bodyQuery.data ?? null;
  const senderDisplay = isMikaOutbound
    ? message.sent_by_email || 'Support'
    : message.from_name || message.sender_handle || message.from_email || 'Unknown';
  const senderAddressOrHandle = message.from_email
    ? `<${message.from_email}>`
    : message.sender_handle || '';
  const senderInitial = (
    message.from_name ||
    message.sender_handle?.replace(/^@/, '') ||
    message.from_email ||
    '?'
  )
    .trim()
    .charAt(0)
    .toUpperCase();
  const toTarget =
    message.to_emails.length > 0
      ? message.to_emails.join(', ')
      : threadChannel === 'telegram'
        ? threadVisibility === 'public_group'
          ? 'Telegram public group'
          : 'Telegram DM'
        : isMikaOutbound
          ? 'customer'
          : `support@${siteDomain}`;
  const quoted = message.channel_meta?.quoted_context ?? null;

  return (
    <article className={`mika-mail-msg-item${isMikaOutbound ? ' is-mika' : ''}`}>
      <header className="mika-mail-msg-head">
        {isMikaOutbound ? (
          <img src={ASSISTANT_AVATAR_URL} alt="Support" className="mika-mail-msg-avatar" />
        ) : (
          <div className="mika-mail-msg-initial">{senderInitial}</div>
        )}
        <div className="mika-mail-msg-head-main">
          <div className="mika-mail-msg-sender-stack">
            <div className="mika-mail-msg-sender-row">
              <strong>{senderDisplay}</strong>
              {senderAddressOrHandle && (
                <span className="mika-mail-msg-addr">{senderAddressOrHandle}</span>
              )}
            </div>
            <div className="mika-mail-msg-to-row">to {toTarget}</div>
          </div>
          <time className="mika-mail-msg-time">{formatDateTime(message.received_at)}</time>
        </div>
      </header>

      <div className="mika-mail-msg-content">
        {quoted && (
          <div
            style={{
              marginBottom: 10,
              padding: '8px 12px',
              borderLeft: '3px solid oklch(80% 0.01 260)',
              borderRadius: '0 8px 8px 0',
              background: 'oklch(97.5% 0.002 260)',
              fontSize: '0.78rem',
              color: 'oklch(38% 0.01 260)',
            }}
          >
            <div style={{ fontWeight: 600, marginBottom: quoted.text ? 2 : 0 }}>
              Replying to{' '}
              {quoted.senderUsername
                ? `@${quoted.senderUsername.replace(/^@/, '')}`
                : quoted.senderName ||
                  (quoted.senderId ? `tg:${quoted.senderId}` : `message #${quoted.messageId}`)}
            </div>
            {quoted.text && <div>{quoted.text}</div>}
          </div>
        )}
        {bodyQuery.isPending && (
          <p className="mika-mail-msg-snippet">{message.snippet || 'Loading…'}</p>
        )}
        {body && (
          <>
            {body.html ? (
              <EmailHtmlFrame html={body.html} />
            ) : (
              <div className="mika-mail-msg-plaintext">
                {body.text || message.snippet || '(empty message)'}
              </div>
            )}
            {body.attachments.length > 0 && (
              <div className="mika-mail-attachments">
                {body.attachments.map((att, idx) => (
                  <a
                    key={`${att.filename ?? 'attachment'}-${idx}`}
                    href={`/api/sites/${siteId}/inbox/messages/${message.id}/attachments/${idx}`}
                    target="_blank"
                    rel="noreferrer"
                    className="mika-mail-attachment-chip"
                  >
                    <PaperclipIcon size={12} />
                    <span>{att.filename || `attachment-${idx + 1}`}</span>
                  </a>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </article>
  );
}

/* ─── Blocklist Bar (Spam tab only) ──────────────────────────────────── */

function MailBlocklistBar({ siteId, onUpdated }: { siteId: number; onUpdated: () => void }) {
  const queryClient = useQueryClient();
  const [patternInput, setPatternInput] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const blocklistQuery = useQuery({
    queryKey: ['site', siteId, 'inbox', 'blocklist'],
    queryFn: () =>
      fetch(`/api/sites/${siteId}/inbox/blocklist`, { credentials: 'include' }).then((res) =>
        readJson<{
          blocklist:
            | string[]
            | { senders?: string[]; domains?: string[]; updatedAt?: string | null };
        }>(res),
      ),
  });

  const rawBlocklist = blocklistQuery.data?.blocklist;
  const entries = Array.isArray(rawBlocklist)
    ? rawBlocklist
    : [
        ...(rawBlocklist?.senders ?? []),
        ...(rawBlocklist?.domains ?? []).map((d) => (d.startsWith('@') ? d : `@${d}`)),
      ];

  const mutateBlocklist = async (action: 'block' | 'unblock', pattern: string) => {
    setSubmitting(true);
    try {
      await fetch(`/api/sites/${siteId}/inbox/blocklist`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, pattern, markExistingSpam: true }),
      }).then((res) => readJson<unknown>(res));
      setPatternInput('');
      await queryClient.invalidateQueries({ queryKey: ['site', siteId, 'inbox', 'blocklist'] });
      onUpdated();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="mika-gmail-blocklist-strip">
      <form
        className="mika-mail-blocklist-form"
        onSubmit={(e) => {
          e.preventDefault();
          const trimmed = patternInput.trim();
          if (!trimmed || submitting) return;
          void mutateBlocklist('block', trimmed);
        }}
      >
        <input
          type="text"
          value={patternInput}
          onChange={(e) => setPatternInput(e.target.value)}
          placeholder="Block email or @domain.com…"
          aria-label="Block email or domain"
        />
        <button type="submit" disabled={!patternInput.trim() || submitting}>
          Block
        </button>
      </form>
      {entries.length > 0 && (
        <div className="mika-mail-blocklist-chips">
          {entries.map((entry) => (
            <span key={entry} className="mika-mail-blocklist-chip">
              <span>{entry}</span>
              <button
                type="button"
                aria-label={`Unblock ${entry}`}
                onClick={() => void mutateBlocklist('unblock', entry)}
              >
                <XIcon size={11} />
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/* ─── Mailbox & Custom Domain Modal (Exported for shared use) ────────── */

export function MailboxDomainModal({
  workspaceId,
  workspaceSlug,
  siteId,
  siteDomain,
  defaultMailbox,
  customReceiveAddress,
  onClose,
}: {
  workspaceId: string;
  workspaceSlug: string;
  siteId: number;
  siteDomain: string;
  defaultMailbox: string;
  customReceiveAddress: string | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [copied, setCopied] = useState(false);
  const [connectError, setConnectError] = useState('');

  const connectionsQuery = useQuery({
    ...emailConnectionsQueryOptions(workspaceId),
    enabled: Boolean(workspaceId),
    retry: false,
  });

  const connectProvider = useMutation({
    mutationFn: (provider: 'cloudflare_email' | 'resend') =>
      apiFetch<{ url: string }>(`/api/email/connections/${provider}/connect`, {
        method: 'POST',
        body: JSON.stringify({
          return_to: `/w/${workspaceSlug}/inbox?site=${siteId}`,
        }),
      }),
    onSuccess: ({ url }) => {
      openConnectorPopup(url, 'arcops-email-oauth', {
        onClosed: () => {
          void connectionsQuery.refetch();
          void queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] });
        },
      });
    },
    onError: (err) => {
      setConnectError(errorMessage(err));
    },
  });

  useEffect(() => {
    return subscribeConnectorCompletion((event) => {
      if (event.provider !== 'cloudflare_email' && event.provider !== 'resend') return;
      if (!event.ok && event.error) {
        setConnectError(event.error);
        return;
      }
      setConnectError('');
      void connectionsQuery.refetch();
      void queryClient.invalidateQueries({ queryKey: ['workspace', workspaceId] });
    });
  }, [connectionsQuery, queryClient, workspaceId]);

  const hasCloudflareConnected = connectionsQuery.data?.connections.some(
    (c) => c.provider === 'cloudflare_email' && c.status === 'active',
  );
  const hasResendConnected = connectionsQuery.data?.connections.some(
    (c) => c.provider === 'resend' && c.status === 'active',
  );

  return (
    <div className="arcops-grok-modal-backdrop" onClick={onClose}>
      <div
        className="arcops-grok-modal-card mika-mail-domain-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Product Email Address & Domain Setup"
        onClick={(e) => e.stopPropagation()}
      >
        <header className="mika-mail-domain-modal-head">
          <div>
            <h3>Product Email Identity</h3>
            <p>Use your built-in @arcops.cc address immediately, or bind {siteDomain}.</p>
          </div>
          <button
            type="button"
            className="mika-mail-icon-btn"
            onClick={onClose}
            aria-label="Close modal"
          >
            <XIcon size={15} />
          </button>
        </header>

        <div className="mika-mail-domain-modal-body">
          <div className="mika-mail-domain-tier">
            <div className="mika-mail-domain-tier-head">
              <div>
                <span className="mika-mail-tier-badge">Default · Active</span>
                <h4>Built-in Arcops Address</h4>
              </div>
            </div>
            <p className="mika-mail-domain-tier-desc">
              Works out of the box with zero DNS setup. Forward your existing{' '}
              <code>support@{siteDomain}</code> inbox here so Arcops and your connected agents can
              triage customer emails immediately.
            </p>
            <div className="mika-mail-copy-box">
              <code>{defaultMailbox}</code>
              <button
                type="button"
                className="mika-mail-secondary-btn"
                onClick={() => {
                  void navigator.clipboard?.writeText(defaultMailbox);
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1800);
                }}
              >
                {copied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                <span>{copied ? 'Copied' : 'Copy'}</span>
              </button>
            </div>
          </div>

          <div className="mika-mail-domain-tier">
            <div className="mika-mail-domain-tier-head">
              <div>
                <span className="mika-mail-tier-badge">Custom Domain</span>
                <h4>Bind support@{siteDomain}</h4>
              </div>
              {customReceiveAddress && (
                <span className="mika-mail-tier-badge">{customReceiveAddress}</span>
              )}
            </div>
            <p className="mika-mail-domain-tier-desc">
              Send and receive directly from your official <code>support@{siteDomain}</code>{' '}
              address.
            </p>

            {connectError && (
              <div className="mika-mail-error-banner" role="alert">
                <span>{connectError}</span>
              </div>
            )}

            <div className="mika-mail-provider-options">
              <div className="mika-mail-provider-card">
                <div className="mika-mail-provider-info">
                  <strong>
                    <LightningIcon size={14} weight="fill" />
                    <span>Cloudflare Auto-Setup</span>
                  </strong>
                  <p>
                    Authorize once and Arcops automatically configures Email Routing &amp; DNS for{' '}
                    <code>{siteDomain}</code>.
                  </p>
                </div>
                <button
                  type="button"
                  className="mika-mail-approve-btn"
                  disabled={connectProvider.isPending}
                  onClick={() => connectProvider.mutate('cloudflare_email')}
                >
                  <span>{hasCloudflareConnected ? 'Reconfigure' : 'Connect Cloudflare'}</span>
                </button>
              </div>

              <div className="mika-mail-provider-card">
                <div className="mika-mail-provider-info">
                  <strong>
                    <GlobeSimpleIcon size={14} />
                    <span>Standard DNS (Resend)</span>
                  </strong>
                  <p>Verify any DNS provider (Namecheap, Route53, GoDaddy) with 3 DNS records.</p>
                </div>
                <button
                  type="button"
                  className="mika-mail-secondary-btn"
                  disabled={connectProvider.isPending}
                  onClick={() => connectProvider.mutate('resend')}
                >
                  <span>{hasResendConnected ? 'Manage' : 'Connect Resend'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/* ─── Helpers ────────────────────────────────────────────────────────── */

function formatThreadParticipants(thread: InboxThread, siteDomain: string): string {
  const domain = siteDomain.toLowerCase();
  const external = thread.participant_emails.filter(
    (email) =>
      !email.toLowerCase().endsWith(`@${domain}`) && !email.toLowerCase().endsWith('@arcops.cc'),
  );
  const visible = external.length > 0 ? external : thread.participant_emails;
  return visible.length > 0 ? visible.join(', ') : 'Unknown sender';
}

function formatGmailDate(iso: string): string {
  const date = new Date(iso);
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes >= 10 * 1024 ? 0 : 1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Request failed.';
}
