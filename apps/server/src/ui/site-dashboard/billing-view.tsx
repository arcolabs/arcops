import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@cloudflare/kumo/components/button';

import { copyToClipboard } from '@/lib/clipboard';
import { formatCount } from '@/ui/format';
import {
  sitePlatformBillingInvoicesQueryOptions,
  sitePlatformBillingQueryOptions,
  siteSummaryQueryOptions,
  workspaceToolUsageQueryOptions,
  type PlatformBillingInvoice,
  type PlatformBillingPayload,
} from '@/ui/query-options';
import { platformBillingHeaderState } from '@/ui/platform-billing-header-state';
import {
  requestPlatformBillingDestination,
  type PlatformBillingAction,
  type PlatformBillingCheckoutInterval,
  type PlatformBillingCheckoutPlan,
  type PlatformBillingTopupDollars,
} from '@/ui/platform-billing-actions';
import { PlatformSubscriptionOffer } from '@/ui/site-dashboard/platform-subscription-dialog';
import './billing-view.css';

function formatBillingDate(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(date);
}

function billingPeriodLabel(billing: PlatformBillingPayload): string | null {
  if (billing.access.access_state === 'trial') {
    const trialEnd = formatBillingDate(billing.entitlement?.trial_ends_at ?? null);
    if (!trialEnd) return null;
    return billing.entitlement?.cancel_at_period_end
      ? `Trial access through ${trialEnd}`
      : `Trial ends ${trialEnd}`;
  }
  const end = formatBillingDate(billing.access.current_period_end);
  if (!end) return null;
  if (billing.entitlement?.cancel_at_period_end) return `Access through ${end}`;
  if (billing.access.access_state === 'active') return `Renews ${end}`;
  return `Current period ends ${end}`;
}

function billingDescription(billing: PlatformBillingPayload): string {
  if (billing.access.source === 'internal') {
    return 'Workspace access and local Agent Runtimes are included for this internal product.';
  }
  if (billing.access.source === 'complimentary') {
    return 'Workspace access and local Agent Runtimes are included for this product.';
  }
  if (billing.access.access_state === 'trial') {
    return billing.entitlement?.cancel_at_period_end
      ? 'Your workspace keeps full access until the trial ends. You will not be charged.'
      : 'Your workspace has full access to Unified Inbox, analytics, and local Agent Runtimes.';
  }
  if (billing.access.access_state === 'active') {
    return billing.entitlement?.cancel_at_period_end
      ? 'Your workspace keeps active access until the end of the current billing period.'
      : 'Your workspace has active access to Unified Inbox, analytics, and local Agent Runtimes.';
  }
  if (billing.access.access_state === 'grace' || billing.access.access_state === 'past_due') {
    return 'Subscription features are paused until the payment method is updated.';
  }
  return 'Subscribe when you are ready to unlock live Unified Inbox delivery and local Agent Runtimes.';
}

function billingStatusLabel(
  billing: PlatformBillingPayload,
  returnState?: 'success' | 'canceled',
): string {
  if (billing.access.source === 'internal') return 'Internal';
  if (billing.access.source === 'complimentary') return 'Complimentary';
  if (billing.access.access_state === 'trial') {
    return billing.entitlement?.cancel_at_period_end ? 'Trial ending' : 'Free trial';
  }
  if (billing.access.access_state === 'active') {
    return billing.entitlement?.cancel_at_period_end ? 'Canceling' : 'Active';
  }
  if (billing.access.access_state === 'grace' || billing.access.access_state === 'past_due') {
    return 'Payment due';
  }
  if (returnState === 'success') return 'Confirming payment';
  return billing.trial_available ? 'Trial available' : 'Not subscribed';
}

function formatInvoiceAmount(amountCents: number, currency: string): string {
  return new Intl.NumberFormat(undefined, {
    style: 'currency',
    currency: currency.toUpperCase(),
  }).format(amountCents / 100);
}

const previewInvoices: PlatformBillingInvoice[] = [
  {
    id: 'preview_invoice_2',
    number: 'ARCOPS-0002',
    created_at: '2026-08-20T12:00:00.000Z',
    amount_cents: 9900,
    currency: 'usd',
    status: 'paid',
    hosted_invoice_url: null,
    invoice_pdf: null,
  },
  {
    id: 'preview_invoice_1',
    number: 'ARCOPS-0001',
    created_at: '2026-07-20T12:00:00.000Z',
    amount_cents: 9900,
    currency: 'usd',
    status: 'paid',
    hosted_invoice_url: null,
    invoice_pdf: null,
  },
];

function BillingHistory({
  invoices,
  isPending,
  isError,
  isFetching,
  preview,
  onRetry,
}: {
  invoices: PlatformBillingInvoice[];
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
  preview: boolean;
  onRetry: () => void;
}) {
  return (
    <section className="arcops-billing-section" aria-labelledby="arcops-billing-history-title">
      <header className="arcops-billing-section-heading">
        <h2 id="arcops-billing-history-title">Billing History</h2>
        <p>View and download invoices for this product.</p>
      </header>

      {isPending ? (
        <div
          className="arcops-billing-history-loading"
          aria-label="Loading invoice history"
          aria-busy="true"
        >
          <div className="skeleton" />
          <div className="skeleton" />
        </div>
      ) : isError ? (
        <div className="arcops-billing-history-message" role="alert">
          <span>Invoice history is temporarily unavailable.</span>
          <Button type="button" variant="secondary" loading={isFetching} onClick={onRetry}>
            Try again
          </Button>
        </div>
      ) : invoices.length === 0 ? (
        <p className="arcops-billing-history-message">No invoices yet.</p>
      ) : (
        <div className="arcops-billing-history-table-wrap">
          <table className="arcops-billing-history-table">
            <thead>
              <tr>
                <th scope="col">Number</th>
                <th scope="col">Date</th>
                <th scope="col">Amount</th>
                <th scope="col">Status</th>
                <th scope="col">
                  <span className="visually-hidden">Invoice actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {invoices.map((invoice) => (
                <tr key={invoice.id}>
                  <td>{invoice.number ?? invoice.id}</td>
                  <td>{formatBillingDate(invoice.created_at) ?? '-'}</td>
                  <td>{formatInvoiceAmount(invoice.amount_cents, invoice.currency)}</td>
                  <td>
                    <span
                      className="arcops-billing-invoice-status"
                      data-status={invoice.status ?? 'unknown'}
                    >
                      {invoice.status ? invoice.status.replaceAll('_', ' ') : 'Unknown'}
                    </span>
                  </td>
                  <td>
                    {invoice.status === 'paid' && invoice.invoice_pdf ? (
                      <a href={invoice.invoice_pdf} target="_blank" rel="noreferrer">
                        Download ↗
                      </a>
                    ) : invoice.hosted_invoice_url ? (
                      <a href={invoice.hosted_invoice_url} target="_blank" rel="noreferrer">
                        {invoice.status === 'open' ? 'Pay ↗' : 'View ↗'}
                      </a>
                    ) : invoice.invoice_pdf ? (
                      <a href={invoice.invoice_pdf} target="_blank" rel="noreferrer">
                        Download ↗
                      </a>
                    ) : preview ? (
                      <button type="button" disabled title="Preview only">
                        Download
                      </button>
                    ) : (
                      <span>-</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

const SELF_HOSTED_TOOL_ENV_SNIPPET = [
  'ARCOPS_SELF_HOSTED=1',
  'ARCOPS_TOOL_KEY=arcops_live_your_write_api_key',
  'ARCOPS_TOOL_URL=https://arcops.cc',
].join('\n');

function formatUsdCents(cents: number): string {
  return `$${(Math.max(0, cents) / 100).toFixed(2)}`;
}

export function ManagedToolCreditsPanel({
  workspaceId,
  siteId,
  canManage = false,
  billing,
  preview = false,
}: {
  workspaceId: string;
  siteId?: number;
  canManage?: boolean;
  billing: PlatformBillingPayload;
  preview?: boolean;
}) {
  const toolUsage = useQuery({
    ...workspaceToolUsageQueryOptions(workspaceId, 30),
    enabled: Boolean(workspaceId) && !preview,
    retry: false,
  });
  const [copiedEnv, setCopiedEnv] = useState(false);
  const [pendingPack, setPendingPack] = useState<PlatformBillingTopupDollars | null>(null);
  const [topupError, setTopupError] = useState('');

  const balanceCents = billing.workspace_usage?.credits_remaining_cents ?? 0;
  const summary = toolUsage.data?.summary;
  const topupEnabled = Boolean(billing.v2?.enabled && billing.v2.topup_packs_enabled);
  const topupPacks: readonly PlatformBillingTopupDollars[] = [10, 25, 100];

  const handleCopyEnv = async () => {
    if (!(await copyToClipboard(SELF_HOSTED_TOOL_ENV_SNIPPET))) return;
    setCopiedEnv(true);
    window.setTimeout(() => setCopiedEnv(false), 1800);
  };

  const handleBuyTopup = async (topupDollars: PlatformBillingTopupDollars) => {
    if (pendingPack !== null || !siteId || preview) return;
    setPendingPack(topupDollars);
    setTopupError('');
    try {
      const destination = await requestPlatformBillingDestination(siteId, 'checkout', {
        topupDollars,
      });
      window.location.assign(destination);
    } catch (error) {
      setTopupError(
        error instanceof Error ? error.message : 'Could not open Tool Credits checkout.',
      );
      setPendingPack(null);
    }
  };

  return (
    <section className="arcops-billing-section" aria-labelledby="arcops-tool-credits-title">
      <header className="arcops-billing-section-heading">
        <h2 id="arcops-tool-credits-title">Managed Tool Credits &amp; Tools Key</h2>
        <p>
          Monthly credits are bundled on Cloud Starter ($5), Growth ($15), and Studio ($35), with
          optional $10, $25, and $100 prepaid packs for Cloud and Self-Hosted instances via{' '}
          <code>ARCOPS_TOOL_KEY</code>.
        </p>
      </header>

      <div className="arcops-tool-credits-card">
        <div className="arcops-tool-credits-stats">
          <div className="arcops-tool-credits-stat">
            <span>{balanceCents > 0 ? 'Credit balance' : 'SEO & Authority access'}</span>
            <strong>{balanceCents > 0 ? formatUsdCents(balanceCents) : 'Included'}</strong>
            <small>
              {balanceCents > 0 ? 'Remaining prepaid balance' : 'Built into Cloud plans'}
            </small>
          </div>
          <div className="arcops-tool-credits-stat">
            <span>30d tool calls</span>
            <strong>
              {summary ? formatCount(summary.total_calls) : toolUsage.isPending ? '...' : '0'}
            </strong>
            <small>
              {summary
                ? `${formatCount(summary.succeeded_calls)} succeeded · ${formatCount(summary.cache_hits)} cached`
                : 'Last 30 days'}
            </small>
          </div>
          <div className="arcops-tool-credits-stat">
            <span>30d billed usage</span>
            <strong>
              {summary
                ? formatUsdCents(summary.total_billed_cents)
                : toolUsage.isPending
                  ? '...'
                  : '$0.00'}
            </strong>
            <small>
              {summary
                ? `${formatCount(summary.refunded_calls)} refunded on error`
                : 'Last 30 days'}
            </small>
          </div>
        </div>

        {billing.v2?.enabled && siteId ? (
          <div className="arcops-tool-credits-topups">
            <div className="arcops-tool-credits-topups-head">
              <div>
                <strong>Buy prepaid Tool Credits</strong>
                <span>One-time USD packs available on Cloud Free and paid Cloud plans.</span>
              </div>
              <div className="arcops-tool-credits-topup-buttons">
                {topupPacks.map((dollars) => (
                  <Button
                    key={dollars}
                    type="button"
                    variant="secondary"
                    size="sm"
                    loading={pendingPack === dollars}
                    disabled={!canManage || !topupEnabled || preview || pendingPack !== null}
                    onClick={() => void handleBuyTopup(dollars)}
                  >
                    {`Add $${dollars}`}
                  </Button>
                ))}
              </div>
            </div>
            {topupError && (
              <p className="arcops-billing-action-error" role="alert">
                {topupError}
              </p>
            )}
          </div>
        ) : null}

        <p className="arcops-tool-credits-note" role="status">
          Cloud Free ($0/mo) includes 1 product, 25k events/mo, full Read MCP/CLI, and draft-only
          Support Inbox. Self-hosted instances (AGPL-3.0) run unlimited products with zero ee/
          gating and can proxy DataForSEO, Ahrefs, and AI Search requests below.
        </p>

        <div className="arcops-tool-credits-env">
          <div className="arcops-tool-credits-env-head">
            <div>
              <strong>Self-Hosted Tools Key (.env)</strong>
              <span>Add a write-scoped API key to proxy managed tools from Docker or Coolify.</span>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void handleCopyEnv()}
            >
              {copiedEnv ? 'Copied .env snippet' : 'Copy .env snippet'}
            </Button>
          </div>
          <pre className="arcops-tool-credits-env-code">
            <code>{SELF_HOSTED_TOOL_ENV_SNIPPET}</code>
          </pre>
        </div>
      </div>
    </section>
  );
}

function BillingLoading() {
  return (
    <div className="arcops-billing-page" aria-label="Loading Billing" aria-busy="true">
      <header className="arcops-billing-heading">
        <div className="skeleton arcops-billing-loading-title" />
        <div className="skeleton arcops-billing-loading-copy" />
      </header>
      <div className="arcops-billing-surface">
        <div className="skeleton arcops-billing-loading-plan" />
        <div className="skeleton arcops-billing-loading-row" />
        <div className="skeleton arcops-billing-loading-row arcops-billing-loading-row-short" />
      </div>
    </div>
  );
}

export function BillingView({
  workspaceId,
  siteId,
  canManage,
  returnState,
  previewSubscribed = false,
}: {
  workspaceId: string;
  siteId: number;
  canManage: boolean;
  returnState?: 'success' | 'canceled';
  previewSubscribed?: boolean;
}) {
  const billing = useQuery({
    ...sitePlatformBillingQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId),
    refetchInterval: (query) =>
      returnState === 'success' &&
      !['trial', 'active'].includes(query.state.data?.access.access_state ?? '')
        ? 3_000
        : false,
  });
  const site = useQuery({
    ...siteSummaryQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId),
  });
  const invoiceHistory = useQuery({
    ...sitePlatformBillingInvoicesQueryOptions(workspaceId, siteId),
    enabled: Boolean(
      workspaceId &&
      siteId &&
      canManage &&
      !previewSubscribed &&
      billing.data?.access.source === 'subscription',
    ),
  });
  const [action, setAction] = useState<PlatformBillingAction | null>(null);
  const [actionError, setActionError] = useState('');
  const [billingInterval, setBillingInterval] = useState<PlatformBillingCheckoutInterval>(() => {
    if (typeof window === 'undefined') return 'month';
    try {
      const fromUrl = new URLSearchParams(window.location.search).get('interval');
      if (fromUrl === 'year' || fromUrl === 'month') return fromUrl;
      const stored = window.sessionStorage.getItem('arcops.pendingBillingInterval');
      if (stored === 'year' || stored === 'month') return stored;
    } catch {
      // Ignore storage access failures.
    }
    return 'month';
  });
  const [pendingV2Plan, setPendingV2Plan] = useState<PlatformBillingCheckoutPlan | null>(null);

  if (billing.isPending) return <BillingLoading />;

  const state = platformBillingHeaderState({
    billing: billing.data,
    isPending: billing.isPending,
    isError: billing.isError,
    canManage,
    returnState,
  });
  const startBilling = async (
    nextAction: PlatformBillingAction,
    opts?: { plan?: PlatformBillingCheckoutPlan; interval?: PlatformBillingCheckoutInterval },
  ) => {
    if (action) return;
    setAction(nextAction);
    setPendingV2Plan(opts?.plan ?? null);
    setActionError('');
    try {
      const explicitPlan =
        nextAction === 'checkout'
          ? (opts?.plan ?? (billing.data?.v2?.enabled ? 'starter_v2' : 'pro'))
          : undefined;
      const destination = await requestPlatformBillingDestination(siteId, nextAction, {
        plan: explicitPlan,
        interval:
          nextAction === 'checkout' && billing.data?.v2?.enabled
            ? (opts?.interval ?? billingInterval)
            : undefined,
      });
      if (typeof window !== 'undefined') {
        try {
          window.sessionStorage.removeItem('arcops.pendingBillingInterval');
        } catch {
          // Ignore storage access failures.
        }
      }
      window.location.assign(destination);
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : 'Billing is temporarily unavailable.',
      );
      setAction(null);
      setPendingV2Plan(null);
    }
  };

  if (billing.isError || !billing.data) {
    return (
      <div className="arcops-billing-page">
        <section className="arcops-billing-error" role="alert">
          <div>
            <strong>Billing is temporarily unavailable</strong>
            <p>No billing action was taken. Your existing access has not changed.</p>
          </div>
          <Button
            type="button"
            variant="secondary"
            loading={billing.isFetching}
            onClick={() => void billing.refetch()}
          >
            Try again
          </Button>
        </section>
      </div>
    );
  }

  const details = billing.data;
  const period = billingPeriodLabel(details);
  const siteName = site.data?.site.name ?? 'Current Product';
  const siteDomain = site.data?.site.domain ?? null;
  const planName = details.workspace_usage?.plan_name ?? 'Ultra';
  const planPriceDollars =
    details.workspace_usage != null
      ? Math.round(details.workspace_usage.plan_price_monthly_cents / 100)
      : 99;
  const productLimit = details.workspace_usage?.product_limit ?? 1;
  const primaryActionLabel =
    state.action === 'portal'
      ? details.access.access_state === 'grace' || details.access.access_state === 'past_due'
        ? 'Update payment'
        : 'Manage subscription'
      : state.action === 'checkout'
        ? details.trial_available
          ? 'Start free trial'
          : 'Subscribe'
        : null;
  const hasSubscription =
    details.access.source === 'internal' ||
    details.access.source === 'complimentary' ||
    ['trial', 'active', 'grace', 'past_due'].includes(details.access.access_state);
  const showSubscribedState = previewSubscribed || hasSubscription;

  if (!showSubscribedState) {
    const v2Plans = [
      {
        id: 'starter_v2' as const,
        name: 'Starter',
        monthlyPrice: '$19',
        annualPrice: '$15',
        annualTotal: 'Billed $180 / year',
        summary: 'Up to 3 active products, full Email + Telegram Inbox, and $5/mo Tool Credits.',
      },
      {
        id: 'growth_v2' as const,
        name: 'Growth',
        monthlyPrice: '$49',
        annualPrice: '$39',
        annualTotal: 'Billed $468 / year',
        summary: 'Up to 10 active products, multi-member RBAC, and $15/mo Tool Credits.',
      },
      {
        id: 'studio_v2' as const,
        name: 'Studio',
        monthlyPrice: '$99',
        annualPrice: '$79',
        annualTotal: 'Billed $948 / year',
        summary: 'Up to 30 active products, full team RBAC, and $35/mo Tool Credits.',
      },
    ] as const;

    return (
      <div className="arcops-billing-page arcops-billing-page-offer">
        {returnState === 'canceled' && (
          <p className="arcops-billing-notice" role="status">
            Checkout was canceled. No charge was made.
          </p>
        )}

        {details.v2?.enabled ? (
          <section
            className="arcops-billing-section"
            aria-labelledby="arcops-billing-v2-plans-title"
          >
            <header className="arcops-billing-v2-head">
              <div className="arcops-billing-section-heading">
                <h1 id="arcops-billing-v2-plans-title">Choose a Cloud plan</h1>
                <p>
                  Upgrade from Cloud Free ($0/mo) for multi-product limits, outbound support, and
                  monthly bundled Tool Credits.
                </p>
              </div>
              <div
                className="arcops-billing-interval-toggle"
                role="group"
                aria-label="Billing interval"
              >
                <button
                  type="button"
                  data-active={billingInterval === 'month' ? 'true' : undefined}
                  aria-pressed={billingInterval === 'month'}
                  onClick={() => setBillingInterval('month')}
                >
                  Monthly
                </button>
                <button
                  type="button"
                  data-active={billingInterval === 'year' ? 'true' : undefined}
                  aria-pressed={billingInterval === 'year'}
                  onClick={() => setBillingInterval('year')}
                >
                  Annual (Save 20%)
                </button>
              </div>
            </header>

            <div className="arcops-billing-v2-grid">
              {v2Plans.map((tier) => (
                <article key={tier.id} className="arcops-billing-v2-card">
                  <div className="arcops-billing-v2-card-head">
                    <h2>{tier.name}</h2>
                    <p className="arcops-current-plan-price">
                      {billingInterval === 'year' ? tier.annualPrice : tier.monthlyPrice}
                      <small>/ month</small>
                    </p>
                    <span className="arcops-billing-v2-subtext">
                      {billingInterval === 'year' ? tier.annualTotal : 'Billed monthly'}
                    </span>
                  </div>
                  <p className="arcops-billing-v2-summary">{tier.summary}</p>
                  <Button
                    type="button"
                    variant={tier.id === 'growth_v2' ? 'primary' : 'secondary'}
                    loading={action === 'checkout' && pendingV2Plan === tier.id}
                    disabled={!canManage || !details.checkout_enabled || Boolean(action)}
                    onClick={() =>
                      void startBilling('checkout', { plan: tier.id, interval: billingInterval })
                    }
                  >
                    {`Choose ${tier.name}`}
                  </Button>
                </article>
              ))}
            </div>
            {actionError && (
              <p className="arcops-billing-action-error" role="alert">
                {actionError}
              </p>
            )}
          </section>
        ) : (
          <PlatformSubscriptionOffer
            pending={action === 'checkout'}
            error={actionError || null}
            trialAvailable={details.trial_available}
            trialDays={details.plan.trial_days}
            monthlyPriceDollars={99}
            onSubscribe={() => void startBilling('checkout')}
          />
        )}

        <ManagedToolCreditsPanel
          workspaceId={workspaceId}
          siteId={siteId}
          canManage={canManage}
          billing={details}
          preview={previewSubscribed}
        />
      </div>
    );
  }

  return (
    <div className="arcops-billing-page arcops-billing-page-subscribed">
      {returnState === 'success' && !['trial', 'active'].includes(details.access.access_state) && (
        <p className="arcops-billing-notice" role="status">
          Stripe is confirming your subscription.
        </p>
      )}
      {returnState === 'canceled' && (
        <p className="arcops-billing-notice" role="status">
          Checkout was canceled. No charge was made.
        </p>
      )}

      <section className="arcops-billing-section" aria-labelledby="arcops-billing-plan-title">
        <header className="arcops-billing-section-heading">
          <h1 id="arcops-billing-plan-title">Current Plan</h1>
          <p>Manage the subscription and payment method for this product.</p>
        </header>

        <div className="arcops-current-plan-card">
          <div className="arcops-current-plan-summary">
            <div>
              <span className="arcops-billing-plan-label">
                {previewSubscribed ? 'Arcops Ultra' : `Arcops ${planName}`}
              </span>
              <p className="arcops-current-plan-price">
                {previewSubscribed
                  ? '$99'
                  : details.access.access_state === 'trial'
                    ? '$0'
                    : `$${planPriceDollars}`}
                <small>
                  {previewSubscribed || details.access.access_state !== 'trial'
                    ? details.v2?.active_interval === 'year'
                      ? '/ month (billed annually)'
                      : '/ month'
                    : 'free trial'}
                </small>
              </p>
            </div>
            <span
              className="arcops-billing-status"
              data-state={previewSubscribed ? 'active' : details.access.access_state}
            >
              {previewSubscribed ? 'Active' : billingStatusLabel(details, returnState)}
            </span>
          </div>

          <p className="arcops-current-plan-benefit">
            ✓{' '}
            {previewSubscribed || productLimit > 1
              ? `Up to ${previewSubscribed ? 5 : productLimit} active products · Unified Inbox, analytics & local Agent Runtimes`
              : '1 active product · Unified Inbox, analytics & local Agent Runtime'}
          </p>

          <dl className="arcops-current-plan-facts">
            <div>
              <dt>Product</dt>
              <dd>
                {siteName}
                {siteDomain ? <span>{siteDomain}</span> : null}
              </dd>
            </div>
            <div>
              <dt>Billing period</dt>
              <dd>{period ?? 'Renews monthly'}</dd>
            </div>
          </dl>

          <div className="arcops-current-plan-actions">
            <p>
              {previewSubscribed || state.action === 'portal'
                ? 'Payment methods and cancellation are managed securely in Stripe.'
                : billingDescription(details)}
            </p>
            {(primaryActionLabel || previewSubscribed) && (
              <Button
                type="button"
                variant="primary"
                loading={Boolean(action)}
                disabled={Boolean(action)}
                onClick={() => {
                  if (!previewSubscribed && state.action) void startBilling(state.action);
                }}
              >
                {previewSubscribed
                  ? 'Manage billing ↗'
                  : `${primaryActionLabel}${state.action === 'portal' ? ' ↗' : ''}`}
              </Button>
            )}
          </div>
          {actionError && (
            <p className="arcops-billing-action-error" role="alert">
              {actionError}
            </p>
          )}
        </div>
      </section>

      <ManagedToolCreditsPanel
        workspaceId={workspaceId}
        siteId={siteId}
        canManage={canManage}
        billing={details}
        preview={previewSubscribed}
      />

      {(previewSubscribed || (details.access.source === 'subscription' && canManage)) && (
        <BillingHistory
          invoices={previewSubscribed ? previewInvoices : (invoiceHistory.data?.invoices ?? [])}
          isPending={!previewSubscribed && invoiceHistory.isPending}
          isError={!previewSubscribed && invoiceHistory.isError}
          isFetching={!previewSubscribed && invoiceHistory.isFetching}
          preview={previewSubscribed}
          onRetry={() => void invoiceHistory.refetch()}
        />
      )}
    </div>
  );
}
