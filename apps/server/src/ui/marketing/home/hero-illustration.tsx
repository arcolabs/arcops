import {
  ChartLineUpIcon,
  CheckCircleIcon,
  CheckIcon,
  ClockIcon,
  CpuIcon,
  CubeIcon,
  EnvelopeSimpleIcon,
  HouseIcon,
  PaperPlaneTiltIcon,
  PlugsConnectedIcon,
  ShieldCheckIcon,
  TerminalWindowIcon,
  TrayIcon,
} from '@phosphor-icons/react';
import { useState } from 'react';

type StageTab = 'overview' | 'inbox' | 'analytics' | 'social' | 'products' | 'agents';
type ProductFilter = 'all' | 'ClipForge' | 'CronPulse' | 'RelayKit';
type QueueTab = 'attention' | 'in_progress' | 'verifying' | 'resolved';

const NAV_ITEMS = [
  { id: 'overview', label: 'Overview', icon: HouseIcon },
  { id: 'inbox', label: 'Inbox', icon: TrayIcon },
  { id: 'analytics', label: 'Analytics', icon: ChartLineUpIcon },
  { id: 'social', label: 'Social', icon: PaperPlaneTiltIcon },
  { id: 'products', label: 'Products', icon: CubeIcon },
  { id: 'agents', label: 'Agents', icon: CpuIcon },
] as const;

const PROVIDERS = [
  { name: 'Google Search Console', icon: '/brand/providers/google-search-console.svg' },
  { name: 'Stripe', icon: '/brand/providers/stripe.svg' },
  { name: 'Cloudflare', icon: '/brand/providers/cloudflare.svg' },
  { name: 'Telegram', icon: '/brand/providers/telegram.svg' },
  { name: 'GitHub', icon: '/brand/providers/github.svg' },
] as const;

const METRICS_BY_PRODUCT: Record<
  ProductFilter,
  { clicks: string; clicksNote: string; mrr: string; mrrNote: string }
> = {
  all: {
    clicks: '18,920',
    clicksNote: 'GSC · Bing · Yandex · AI Search',
    mrr: '$6,480',
    mrrNote: 'Illustrative · 3 products',
  },
  ClipForge: {
    clicks: '9,410',
    clicksNote: 'GSC · Bing · Yandex · AI Search',
    mrr: '$3,180',
    mrrNote: 'Illustrative · Video editor SaaS',
  },
  CronPulse: {
    clicks: '5,270',
    clicksNote: 'GSC · Bing · Yandex · AI Search',
    mrr: '$1,740',
    mrrNote: 'Illustrative · Job monitoring',
  },
  RelayKit: {
    clicks: '4,240',
    clicksNote: 'GSC · Bing · Yandex · AI Search',
    mrr: '$1,560',
    mrrNote: 'Illustrative · Webhook relay',
  },
};

const QUEUE_ITEMS = [
  {
    id: 'clipforge-email',
    channel: 'Email',
    product: 'ClipForge' as const,
    agent: 'arcops daemon',
    title: 'Billing receipt reply drafted for Riley Chen',
    detail: 'Illustrative Starter plan · PII guardrail passed',
    preview:
      'Hi Riley, attached is your updated VAT receipt and a direct link to Billing settings.',
    approveLabel: 'Approve & send',
    approvedLabel: 'Approved · Sent',
  },
  {
    id: 'cronpulse-backlinks',
    channel: 'Search',
    product: 'CronPulse' as const,
    agent: 'Claude',
    title: '3 broken backlink targets (HTTP 404) fixed in PR #42',
    detail: 'Yandex + AI Search signal · Typecheck and redirect tests green',
    preview: 'Added 301 redirects for /docs/heartbeat-alerts and /pricing/teams.',
    approveLabel: 'Approve PR #42',
    approvedLabel: 'Approved · PR ready',
  },
] as const;

const ACTIVE_WORK_ITEMS = [
  {
    id: 'cronpulse-docs',
    status: 'in_progress' as const,
    channel: 'SEO',
    product: 'CronPulse' as const,
    agent: 'Codex',
    title: 'Refresh /cron-monitoring copy from AI Search queries',
    detail: 'Claimed 12m ago · Running local typecheck before opening PR #43',
  },
  {
    id: 'relaykit-verify',
    status: 'verifying' as const,
    channel: 'Health',
    product: 'RelayKit' as const,
    agent: 'arcops daemon',
    title: 'Verify HTTP 200 and canonical headers on /pricing',
    detail: 'Post-deploy probe running · 2 of 3 edge checks passed',
  },
  {
    id: 'clipforge-resolved',
    status: 'resolved' as const,
    channel: 'Telegram',
    product: 'ClipForge' as const,
    agent: 'arcops daemon',
    title: 'Resolved 4K export quota question for @kaito_edit',
    detail: 'Approved by founder · Delivered via Telegram bot',
  },
] as const;

const INBOX_THREADS = [
  {
    id: 'thr-1',
    channel: 'Email',
    product: 'ClipForge' as const,
    sender: 'Riley Chen',
    subject: 'Updated VAT receipt for May invoice',
    customerDossier: 'Illustrative Starter · 14 sessions via t.js',
    status: 'Draft ready',
  },
  {
    id: 'thr-2',
    channel: 'Telegram',
    product: 'CronPulse' as const,
    sender: '@kaito_edit',
    subject: 'Webhook retry alert threshold on team plan',
    customerDossier: 'Illustrative Growth · 3 members active',
    status: 'Draft ready',
  },
  {
    id: 'thr-3',
    channel: 'Email',
    product: 'RelayKit' as const,
    sender: 'Morgan Lee',
    subject: 'Switch billing contact on annual plan',
    customerDossier: 'Illustrative Studio · Verified customer',
    status: 'Approved',
  },
] as const;

const ANALYTICS_ROWS = [
  {
    id: 'gsc',
    product: 'ClipForge' as const,
    source: 'Google Search Console',
    clicks: '9,410 clicks',
    revenue: '$3,180 MRR',
    note: 'Top path: /batch-clip-resize · +18% 28d',
  },
  {
    id: 'yandex',
    product: 'CronPulse' as const,
    source: 'Bing, Yandex & AI Search',
    clicks: '5,270 clicks',
    revenue: '$1,740 MRR',
    note: 'Top path: /dead-man-switch · +24% 28d',
  },
  {
    id: 'relay',
    product: 'RelayKit' as const,
    source: 'First-Party Traffic + Stripe',
    clicks: '4,240 clicks',
    revenue: '$1,560 MRR',
    note: 'Top path: /webhook-replay · +11% 28d',
  },
] as const;

const SOCIAL_POSTS = [
  {
    id: 'soc-1',
    product: 'ClipForge' as const,
    channel: 'X / Changelog',
    title: 'v2.4 vertical caption preset release note',
    detail: 'Drafted by Claude from merged PR #118 · Awaiting approval',
    status: 'Draft ready',
  },
  {
    id: 'soc-2',
    product: 'CronPulse' as const,
    channel: 'Changelog',
    title: 'Zero-downtime heartbeat alerts walkthrough',
    detail: 'Linked to /docs/heartbeat-alerts · Scheduled after redirect check',
    status: 'Queued',
  },
] as const;

const PRODUCT_PULSE = [
  {
    name: 'ClipForge',
    domain: 'clipforge.app',
    mrr: '$3,180',
    clicks: '9,410',
    inbox: '1 draft ready',
    health: 'OAuth ok · Daemon online',
  },
  {
    name: 'CronPulse',
    domain: 'cronpulse.dev',
    mrr: '$1,740',
    clicks: '5,270',
    inbox: '1 draft ready',
    health: 'OAuth ok · Claude connected',
  },
  {
    name: 'RelayKit',
    domain: 'relaykit.io',
    mrr: '$1,560',
    clicks: '4,240',
    inbox: '0 drafts pending',
    health: 'OAuth ok · Cursor connected',
  },
] as const;

const AGENT_KEYS = [
  {
    agent: 'Claude & Cursor',
    scope: 'write',
    product: 'CronPulse' as const,
    status: 'Online · OAuth 2.1 MCP',
    lastTask: 'Opened PR #42 for 3 broken backlink targets',
  },
  {
    agent: 'arcops daemon',
    scope: 'draft',
    product: 'ClipForge' as const,
    status: 'Online · Support Inbox',
    lastTask: 'Drafted 2 support replies behind PII guardrail',
  },
  {
    agent: 'Codex & Antigravity',
    scope: 'read',
    product: 'RelayKit' as const,
    status: 'Online · Scoped read key',
    lastTask: 'Summarized 28d Stripe attribution and search delta',
  },
] as const;

export function HeroIllustration() {
  const [activeTab, setActiveTab] = useState<StageTab>('overview');
  const [productFilter, setProductFilter] = useState<ProductFilter>('all');
  const [queueTab, setQueueTab] = useState<QueueTab>('attention');
  const [approvedIds, setApprovedIds] = useState<Record<string, boolean>>({});

  const matchesProduct = (product: 'ClipForge' | 'CronPulse' | 'RelayKit') =>
    productFilter === 'all' || product === productFilter;

  const visibleQueue = QUEUE_ITEMS.filter((item) => matchesProduct(item.product));
  const attentionPendingCount = visibleQueue.filter((item) => !approvedIds[item.id]).length;

  const inProgressItems = ACTIVE_WORK_ITEMS.filter(
    (item) => item.status === 'in_progress' && matchesProduct(item.product),
  );
  const verifyingItems = ACTIVE_WORK_ITEMS.filter(
    (item) => item.status === 'verifying' && matchesProduct(item.product),
  );
  const baseResolvedItems = ACTIVE_WORK_ITEMS.filter(
    (item) => item.status === 'resolved' && matchesProduct(item.product),
  );
  const approvedAsResolved = visibleQueue.filter((item) => Boolean(approvedIds[item.id]));

  const queueCounts: Record<QueueTab, number> = {
    attention: attentionPendingCount,
    in_progress: inProgressItems.length,
    verifying: verifyingItems.length,
    resolved: baseResolvedItems.length + approvedAsResolved.length,
  };

  const visibleThreads = INBOX_THREADS.filter((item) => matchesProduct(item.product));
  const visibleAnalytics = ANALYTICS_ROWS.filter((item) => matchesProduct(item.product));
  const visibleSocial = SOCIAL_POSTS.filter((item) => matchesProduct(item.product));
  const visibleProducts = PRODUCT_PULSE.filter(
    (item) => productFilter === 'all' || item.name === productFilter,
  );
  const visibleAgents = AGENT_KEYS.filter((item) => matchesProduct(item.product));

  const metrics = METRICS_BY_PRODUCT[productFilter];

  const toggleApproval = (id: string) => {
    setApprovedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <div className="mkt-demo-illustration mkt-cp-illustration">
      <div
        className="mkt-demo-visual"
        role="group"
        aria-label="Interactive preview of the Arcops product ops control plane across ClipForge, CronPulse, and RelayKit"
      >
        <div className="mkt-demo-frame-area">
          <div className="mkt-demo-browser-frame mkt-cp-frame">
            <div className="mkt-cp-app">
              <aside className="mkt-cp-sidebar">
                <div className="mkt-cp-brand">
                  <img src="/arcops-logo.png" alt="Arcops" className="mkt-cp-brand-logo" />
                  <span>AGPL-3.0</span>
                </div>

                <nav className="mkt-cp-nav" aria-label="Control plane sections">
                  {NAV_ITEMS.map((item) => {
                    const Icon = item.icon;
                    const isActive = activeTab === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={`mkt-cp-nav-item${isActive ? ' is-active' : ''}`}
                        onClick={() => setActiveTab(item.id)}
                      >
                        <span className="mkt-cp-nav-label">
                          <Icon
                            size={16}
                            weight={isActive ? 'fill' : 'regular'}
                            aria-hidden="true"
                          />
                          <span>{item.label}</span>
                        </span>
                        {item.id === 'overview' && attentionPendingCount > 0 ? (
                          <span className="mkt-cp-nav-count">{attentionPendingCount}</span>
                        ) : null}
                      </button>
                    );
                  })}
                </nav>

                <div className="mkt-cp-sidebar-footer">
                  <button
                    type="button"
                    className="mkt-cp-connect-pill"
                    onClick={() => setActiveTab('products')}
                  >
                    <span className="mkt-cp-connect-title">
                      <PlugsConnectedIcon size={13} aria-hidden="true" />
                      <span>Connect apps</span>
                    </span>
                    <span className="mkt-cp-providers" aria-label="Connected providers">
                      {PROVIDERS.map((provider) => (
                        <span
                          className="mkt-cp-provider-tile"
                          key={provider.name}
                          title={provider.name}
                        >
                          <img src={provider.icon} alt={provider.name} />
                        </span>
                      ))}
                    </span>
                  </button>
                </div>
              </aside>

              <div className="mkt-cp-main">
                <header className="mkt-cp-topbar">
                  <div className="mkt-cp-mobile-tabs" role="tablist" aria-label="Preview view">
                    {NAV_ITEMS.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        role="tab"
                        aria-selected={activeTab === item.id}
                        className={`mkt-cp-pill-btn${activeTab === item.id ? ' is-active' : ''}`}
                        onClick={() => setActiveTab(item.id)}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>

                  <div className="mkt-cp-workspace-title">
                    <strong>Portfolio Overview</strong>
                  </div>

                  <div className="mkt-cp-topbar-right">
                    <div className="mkt-cp-filter" role="group" aria-label="Filter by product">
                      {(['all', 'ClipForge', 'CronPulse', 'RelayKit'] as const).map((filter) => (
                        <button
                          key={filter}
                          type="button"
                          aria-pressed={productFilter === filter}
                          className={`mkt-cp-pill-btn${productFilter === filter ? ' is-active' : ''}`}
                          onClick={() => setProductFilter(filter)}
                        >
                          {filter === 'all' ? 'All products' : filter}
                        </button>
                      ))}
                    </div>

                    <button
                      type="button"
                      className="mkt-cp-agent-status"
                      onClick={() => setActiveTab('agents')}
                    >
                      <i className="mkt-cp-status-dot" aria-hidden="true" />
                      <span>2 local agents online</span>
                    </button>
                  </div>
                </header>

                <div className="mkt-cp-body">
                  {activeTab === 'overview' ? (
                    <>
                      <div className="mkt-cp-pulse-strip">
                        <div className="mkt-cp-metric">
                          <span>Search clicks (28d)</span>
                          <strong>{metrics.clicks}</strong>
                          <small>{metrics.clicksNote}</small>
                        </div>
                        <div className="mkt-cp-metric">
                          <span>Attributed MRR</span>
                          <strong>{metrics.mrr}</strong>
                          <small>{metrics.mrrNote}</small>
                        </div>
                        <div className="mkt-cp-metric">
                          <span>Action Queue</span>
                          <strong>{attentionPendingCount}</strong>
                          <small>
                            {attentionPendingCount === 1 ? 'Pending review' : 'Pending reviews'}
                          </small>
                        </div>
                      </div>

                      <section className="mkt-cp-queue-panel" aria-label="Action Queue">
                        <div className="mkt-cp-queue-head">
                          <h2>Action Queue</h2>
                          <div
                            className="mkt-cp-queue-tabs"
                            role="tablist"
                            aria-label="Queue status"
                          >
                            {(
                              [
                                { id: 'attention', label: 'Needs Attention' },
                                { id: 'in_progress', label: 'In Progress' },
                                { id: 'verifying', label: 'Verifying' },
                                { id: 'resolved', label: 'Resolved' },
                              ] as const
                            ).map((tab) => (
                              <button
                                key={tab.id}
                                type="button"
                                role="tab"
                                aria-selected={queueTab === tab.id}
                                className={`mkt-cp-queue-tab${queueTab === tab.id ? ' is-active' : ''}`}
                                onClick={() => setQueueTab(tab.id)}
                              >
                                <span>{tab.label}</span>
                                <span className="mkt-cp-queue-tab-count">
                                  {queueCounts[tab.id]}
                                </span>
                              </button>
                            ))}
                          </div>
                        </div>

                        {queueTab === 'attention' ? (
                          <div className="mkt-cp-queue">
                            {visibleQueue.map((item) => {
                              const isApproved = Boolean(approvedIds[item.id]);
                              return (
                                <article
                                  key={item.id}
                                  className={`mkt-cp-card${isApproved ? ' is-approved' : ''}`}
                                >
                                  <div className="mkt-cp-card-head">
                                    <span className="mkt-cp-badge">{item.channel}</span>
                                    <span className="mkt-cp-product-tag">{item.product}</span>
                                    <span className="mkt-cp-agent-by">
                                      Prepared by {item.agent}
                                    </span>
                                  </div>
                                  <h3>{item.title}</h3>
                                  <p className="mkt-cp-card-detail">{item.detail}</p>
                                  <p className="mkt-cp-card-preview">{item.preview}</p>
                                  <div className="mkt-cp-card-actions">
                                    <button
                                      type="button"
                                      className={`mkt-cp-approve-btn${isApproved ? ' is-done' : ''}`}
                                      onClick={() => toggleApproval(item.id)}
                                    >
                                      {isApproved ? (
                                        <>
                                          <CheckIcon aria-hidden="true" weight="bold" />
                                          {item.approvedLabel}
                                        </>
                                      ) : (
                                        item.approveLabel
                                      )}
                                    </button>
                                    {isApproved ? (
                                      <button
                                        type="button"
                                        className="mkt-cp-undo-btn"
                                        onClick={() => toggleApproval(item.id)}
                                      >
                                        Undo
                                      </button>
                                    ) : null}
                                  </div>
                                </article>
                              );
                            })}
                          </div>
                        ) : null}

                        {queueTab === 'in_progress' ? (
                          <div className="mkt-cp-queue">
                            {inProgressItems.map((item) => (
                              <article key={item.id} className="mkt-cp-card">
                                <div className="mkt-cp-card-head">
                                  <span className="mkt-cp-badge">{item.channel}</span>
                                  <span className="mkt-cp-product-tag">{item.product}</span>
                                  <span className="mkt-cp-agent-by">Claimed by {item.agent}</span>
                                </div>
                                <h3>{item.title}</h3>
                                <p className="mkt-cp-card-detail">{item.detail}</p>
                                <div className="mkt-cp-card-actions">
                                  <span className="mkt-cp-status-chip">
                                    <ClockIcon size={13} aria-hidden="true" />
                                    In Progress
                                  </span>
                                </div>
                              </article>
                            ))}
                          </div>
                        ) : null}

                        {queueTab === 'verifying' ? (
                          <div className="mkt-cp-queue">
                            {verifyingItems.map((item) => (
                              <article key={item.id} className="mkt-cp-card">
                                <div className="mkt-cp-card-head">
                                  <span className="mkt-cp-badge">{item.channel}</span>
                                  <span className="mkt-cp-product-tag">{item.product}</span>
                                  <span className="mkt-cp-agent-by">Checked by {item.agent}</span>
                                </div>
                                <h3>{item.title}</h3>
                                <p className="mkt-cp-card-detail">{item.detail}</p>
                                <div className="mkt-cp-card-actions">
                                  <span className="mkt-cp-status-chip">
                                    <ShieldCheckIcon size={13} aria-hidden="true" />
                                    Verifying
                                  </span>
                                </div>
                              </article>
                            ))}
                          </div>
                        ) : null}

                        {queueTab === 'resolved' ? (
                          <div className="mkt-cp-queue">
                            {approvedAsResolved.map((item) => (
                              <article key={item.id} className="mkt-cp-card is-approved">
                                <div className="mkt-cp-card-head">
                                  <span className="mkt-cp-badge">{item.channel}</span>
                                  <span className="mkt-cp-product-tag">{item.product}</span>
                                  <span className="mkt-cp-agent-by">Approved by founder</span>
                                </div>
                                <h3>{item.title}</h3>
                                <p className="mkt-cp-card-detail">{item.detail}</p>
                                <div className="mkt-cp-card-actions">
                                  <span className="mkt-cp-approve-btn is-done">
                                    <CheckIcon aria-hidden="true" weight="bold" />
                                    {item.approvedLabel}
                                  </span>
                                  <button
                                    type="button"
                                    className="mkt-cp-undo-btn"
                                    onClick={() => toggleApproval(item.id)}
                                  >
                                    Undo
                                  </button>
                                </div>
                              </article>
                            ))}
                            {baseResolvedItems.map((item) => (
                              <article key={item.id} className="mkt-cp-card is-approved">
                                <div className="mkt-cp-card-head">
                                  <span className="mkt-cp-badge">{item.channel}</span>
                                  <span className="mkt-cp-product-tag">{item.product}</span>
                                  <span className="mkt-cp-agent-by">Handled by {item.agent}</span>
                                </div>
                                <h3>{item.title}</h3>
                                <p className="mkt-cp-card-detail">{item.detail}</p>
                                <div className="mkt-cp-card-actions">
                                  <span className="mkt-cp-status-chip is-done">
                                    <CheckCircleIcon size={13} weight="fill" aria-hidden="true" />
                                    Resolved
                                  </span>
                                </div>
                              </article>
                            ))}
                          </div>
                        ) : null}
                      </section>
                    </>
                  ) : null}

                  {activeTab === 'inbox' ? (
                    <div className="mkt-cp-inbox">
                      {visibleThreads.map((thread) => (
                        <article className="mkt-cp-inbox-row" key={thread.id}>
                          <div className="mkt-cp-inbox-left">
                            <span className="mkt-cp-inbox-icon" aria-hidden="true">
                              <EnvelopeSimpleIcon weight="regular" />
                            </span>
                            <div className="mkt-cp-inbox-meta">
                              <div className="mkt-cp-inbox-top">
                                <strong>{thread.sender}</strong>
                                <span className="mkt-cp-badge">{thread.channel}</span>
                                <span className="mkt-cp-product-tag">{thread.product}</span>
                              </div>
                              <p className="mkt-cp-inbox-subject">{thread.subject}</p>
                              <span className="mkt-cp-inbox-dossier">{thread.customerDossier}</span>
                            </div>
                          </div>
                          <span
                            className={`mkt-cp-inbox-status${thread.status === 'Draft ready' ? ' is-draft' : ''}`}
                          >
                            {thread.status}
                          </span>
                        </article>
                      ))}
                    </div>
                  ) : null}

                  {activeTab === 'analytics' ? (
                    <div className="mkt-cp-inbox">
                      {visibleAnalytics.map((row) => (
                        <article className="mkt-cp-inbox-row" key={row.id}>
                          <div className="mkt-cp-inbox-left">
                            <span className="mkt-cp-inbox-icon" aria-hidden="true">
                              <ChartLineUpIcon weight="regular" />
                            </span>
                            <div className="mkt-cp-inbox-meta">
                              <div className="mkt-cp-inbox-top">
                                <strong>{row.source}</strong>
                                <span className="mkt-cp-product-tag">{row.product}</span>
                              </div>
                              <p className="mkt-cp-inbox-subject">
                                {row.clicks} · {row.revenue}
                              </p>
                              <span className="mkt-cp-inbox-dossier">{row.note}</span>
                            </div>
                          </div>
                          <span className="mkt-cp-inbox-status">Synced</span>
                        </article>
                      ))}
                    </div>
                  ) : null}

                  {activeTab === 'social' ? (
                    <div className="mkt-cp-inbox">
                      {visibleSocial.map((post) => (
                        <article className="mkt-cp-inbox-row" key={post.id}>
                          <div className="mkt-cp-inbox-left">
                            <span className="mkt-cp-inbox-icon" aria-hidden="true">
                              <PaperPlaneTiltIcon weight="regular" />
                            </span>
                            <div className="mkt-cp-inbox-meta">
                              <div className="mkt-cp-inbox-top">
                                <strong>{post.title}</strong>
                                <span className="mkt-cp-badge">{post.channel}</span>
                                <span className="mkt-cp-product-tag">{post.product}</span>
                              </div>
                              <p className="mkt-cp-inbox-subject">{post.detail}</p>
                            </div>
                          </div>
                          <span
                            className={`mkt-cp-inbox-status${post.status === 'Draft ready' ? ' is-draft' : ''}`}
                          >
                            {post.status}
                          </span>
                        </article>
                      ))}
                    </div>
                  ) : null}

                  {activeTab === 'products' ? (
                    <div className="mkt-cp-inbox">
                      {visibleProducts.map((prod) => (
                        <article className="mkt-cp-inbox-row" key={prod.name}>
                          <div className="mkt-cp-inbox-left">
                            <span className="mkt-cp-inbox-icon" aria-hidden="true">
                              <CubeIcon weight="regular" />
                            </span>
                            <div className="mkt-cp-inbox-meta">
                              <div className="mkt-cp-inbox-top">
                                <strong>{prod.name}</strong>
                                <span className="mkt-cp-badge">{prod.domain}</span>
                              </div>
                              <p className="mkt-cp-inbox-subject">
                                {prod.mrr} MRR (illustrative) · {prod.clicks} clicks (28d)
                              </p>
                              <span className="mkt-cp-inbox-dossier">
                                {prod.inbox} · {prod.health}
                              </span>
                            </div>
                          </div>
                          <span className="mkt-cp-inbox-status">Active</span>
                        </article>
                      ))}
                    </div>
                  ) : null}

                  {activeTab === 'agents' ? (
                    <div className="mkt-cp-agents">
                      <div className="mkt-cp-agents-list">
                        {visibleAgents.map((item) => (
                          <article className="mkt-cp-agent-row" key={item.agent}>
                            <div className="mkt-cp-agent-head">
                              <TerminalWindowIcon aria-hidden="true" />
                              <strong>{item.agent}</strong>
                              <span className="mkt-cp-scope-tag">scope: {item.scope}</span>
                              <span className="mkt-cp-product-tag">{item.product}</span>
                            </div>
                            <p className="mkt-cp-agent-task">{item.lastTask}</p>
                            <span className="mkt-cp-agent-meta">{item.status}</span>
                          </article>
                        ))}
                      </div>
                      <div className="mkt-cp-install-box">
                        <span>Connect any AI agent in 2 commands</span>
                        <code>npx skills add arcolabs/arcops</code>
                        <code>docker compose up -d</code>
                      </div>
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
