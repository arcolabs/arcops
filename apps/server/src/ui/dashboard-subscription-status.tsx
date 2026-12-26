import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Button } from '@cloudflare/kumo/components/button';
import { ArrowRightIcon, SparkleIcon, WarningCircleIcon } from '@phosphor-icons/react';
import { useState } from 'react';

import { requestPlatformBillingDestination } from '@/ui/platform-billing-actions';
import { sitePlatformBillingQueryOptions } from '@/ui/query-options';
import { PlatformSubscriptionDialog } from '@/ui/site-dashboard/platform-subscription-dialog';
import { useWorkspaceRoute } from '@/ui/workspace-route';

const dayMs = 24 * 60 * 60 * 1_000;

function trialDaysLeft(trialEndsAt: string | null): number | null {
  if (!trialEndsAt) return null;
  const trialEnd = new Date(trialEndsAt).getTime();
  if (!Number.isFinite(trialEnd)) return null;
  return Math.max(0, Math.ceil((trialEnd - Date.now()) / dayMs));
}

function formatMonthlyPrice(amountCents: number, currency: string): string {
  const amount = amountCents / 100;
  if (currency === 'usd') return `$${Number.isInteger(amount) ? amount : amount.toFixed(2)}`;
  return `${amount} ${currency.toUpperCase()}`;
}

function formatEndDate(value: string | null): string | null {
  if (!value) return null;
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return null;
  return new Date(time).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

type SubscriptionPreview = 'unsubscribed' | 'trial' | 'active' | 'past_due' | 'included';

function subscriptionPreview(): SubscriptionPreview | null {
  if (typeof window === 'undefined') return null;
  const preview = new URL(window.location.href).searchParams.get('subscriptionPreview');
  return ['unsubscribed', 'trial', 'active', 'past_due', 'included'].includes(preview ?? '')
    ? (preview as SubscriptionPreview)
    : null;
}

type ViewState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'checkout'; trialAvailable: boolean; trialDays: number; price: string }
  | { kind: 'trial'; daysLeft: number | null; urgent: boolean }
  | { kind: 'ending'; date: string | null }
  | { kind: 'active' }
  | { kind: 'past_due' }
  | { kind: 'included' };

export function DashboardSubscriptionStatus({
  workspaceId,
  siteId,
}: {
  workspaceId: string;
  siteId: number;
}) {
  const route = useWorkspaceRoute();
  const navigate = useNavigate();
  const openBillingSettings = () => {
    if (route.onOpenSettingsModal) {
      route.onOpenSettingsModal('usage');
      return;
    }
    void navigate({ to: route.path('/settings/billing'), search: { site: siteId } });
  };
  const billing = useQuery({
    ...sitePlatformBillingQueryOptions(workspaceId, siteId),
    enabled: Boolean(workspaceId && siteId),
  });
  const href = `${route.path('/settings/billing')}?site=${siteId}`;
  const preview = subscriptionPreview();
  const [subscriptionOpen, setSubscriptionOpen] = useState(false);
  const [checkoutPending, setCheckoutPending] = useState(false);
  const [checkoutError, setCheckoutError] = useState('');

  let state: ViewState = { kind: 'loading' };

  if (billing.isError) {
    state = { kind: 'error' };
  } else if (billing.data) {
    const { access, entitlement, plan, trial_available: trialAvailable } = billing.data;
    const price = formatMonthlyPrice(plan.amount_cents, plan.currency);
    if (access.source === 'internal' || access.source === 'complimentary') {
      state = { kind: 'included' };
    } else if (access.access_state === 'trial') {
      const daysLeft = trialDaysLeft(entitlement?.trial_ends_at ?? null);
      state = {
        kind: 'trial',
        daysLeft,
        urgent: daysLeft !== null && daysLeft <= 2,
      };
    } else if (access.access_state === 'active') {
      state = entitlement?.cancel_at_period_end
        ? { kind: 'ending', date: formatEndDate(entitlement.current_period_end) }
        : { kind: 'active' };
    } else if (access.access_state === 'grace' || access.access_state === 'past_due') {
      state = { kind: 'past_due' };
    } else {
      state = { kind: 'checkout', trialAvailable, trialDays: plan.trial_days, price };
    }
  }

  if (preview === 'unsubscribed') {
    state = { kind: 'checkout', trialAvailable: true, trialDays: 30, price: '$99' };
  } else if (preview === 'trial') {
    state = { kind: 'trial', daysLeft: 5, urgent: false };
  } else if (preview === 'active') {
    state = { kind: 'active' };
  } else if (preview === 'past_due') {
    state = { kind: 'past_due' };
  } else if (preview === 'included') {
    state = { kind: 'included' };
  }

  const startCheckout = async () => {
    if (checkoutPending) return;
    setCheckoutPending(true);
    setCheckoutError('');
    try {
      const explicitPlan = billing.data?.v2?.enabled ? 'starter_v2' : 'pro';
      const destination = await requestPlatformBillingDestination(siteId, 'checkout', {
        plan: explicitPlan,
        ...(billing.data?.v2?.enabled ? { interval: 'month' as const } : {}),
      });
      window.location.assign(destination);
    } catch (error) {
      setCheckoutError(
        error instanceof Error ? error.message : 'Billing is temporarily unavailable.',
      );
      setCheckoutPending(false);
    }
  };

  const renderBody = () => {
    switch (state.kind) {
      case 'loading':
        return <div className="arcops-plan-skeleton" aria-hidden="true" />;
      case 'error':
        return (
          <div className="arcops-plan-row">
            <span className="arcops-plan-muted">Billing unavailable</span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              loading={billing.isFetching}
              onClick={() => void billing.refetch()}
            >
              Retry
            </Button>
          </div>
        );
      case 'checkout':
        return (
          <div className="arcops-plan-card arcops-plan-card--cta">
            <div className="arcops-plan-card-row">
              <span className="arcops-plan-card-label">
                <SparkleIcon size={14} weight="fill" aria-hidden="true" />
                {state.trialAvailable ? 'Free trial' : 'Arcops Growth'}
              </span>
            </div>
            <p className="arcops-plan-card-note">
              {state.trialAvailable ? (
                <>
                  First 3 deliverables free (up to {state.trialDays} days), then {state.price}/mo.
                  <br />
                  Cancel anytime.
                </>
              ) : (
                `${state.price}/mo · cancel anytime`
              )}
            </p>
            <Button
              type="button"
              variant="primary"
              size="sm"
              loading={checkoutPending}
              onClick={() => setSubscriptionOpen(true)}
            >
              {state.trialAvailable ? 'Start free trial' : 'Upgrade to Growth'}
            </Button>
          </div>
        );
      case 'trial':
        return (
          <div className={`arcops-plan-card${state.urgent ? ' arcops-plan-card--urgent' : ''}`}>
            <div className="arcops-plan-card-row">
              <span className="arcops-plan-card-label">
                {state.daysLeft === 0
                  ? 'Trial ends today'
                  : state.daysLeft === null
                    ? 'Free trial'
                    : `Free trial · ${state.daysLeft} ${state.daysLeft === 1 ? 'day' : 'days'} left`}
              </span>
              <Button type="button" variant="secondary" size="xs" onClick={openBillingSettings}>
                Manage
              </Button>
            </div>
          </div>
        );
      case 'ending':
        return (
          <div className="arcops-plan-card arcops-plan-card--warning">
            <div className="arcops-plan-card-row">
              <span className="arcops-plan-card-label">
                {state.date ? `Growth ends ${state.date}` : 'Growth ends soon'}
              </span>
              <Button type="button" variant="secondary" size="xs" onClick={openBillingSettings}>
                Manage
              </Button>
            </div>
          </div>
        );
      case 'past_due':
        return (
          <div className="arcops-plan-card arcops-plan-card--danger">
            <div className="arcops-plan-card-row">
              <span className="arcops-plan-card-label">
                <WarningCircleIcon size={14} weight="fill" aria-hidden="true" />
                Payment failed
              </span>
              <Button
                type="button"
                variant="secondary-destructive"
                size="xs"
                onClick={openBillingSettings}
              >
                Update billing
              </Button>
            </div>
            <p className="arcops-plan-card-note">Update your payment method to keep access.</p>
          </div>
        );
      case 'active': {
        const activeTierLabel =
          billing.data?.v2?.active_tier === 'studio_v2'
            ? 'Studio active'
            : billing.data?.v2?.active_tier === 'growth_v2'
              ? 'Growth active'
              : billing.data?.v2?.active_tier === 'starter_v2'
                ? 'Starter active'
                : 'Growth active';
        return (
          <a className="arcops-plan-link" href={href}>
            {activeTierLabel}
            <span className="arcops-plan-link-action">
              Manage plan <ArrowRightIcon size={12} aria-hidden="true" />
            </span>
          </a>
        );
      }
      case 'included':
        return (
          <a className="arcops-plan-link" href={href}>
            Growth included
            <span className="arcops-plan-link-action">
              Manage <ArrowRightIcon size={12} aria-hidden="true" />
            </span>
          </a>
        );
    }
  };

  return (
    <>
      <div className="arcops-dashboard-subscription">{renderBody()}</div>
      <PlatformSubscriptionDialog
        open={subscriptionOpen}
        pending={checkoutPending}
        error={checkoutError || null}
        trialAvailable={billing.data?.trial_available ?? true}
        trialDays={billing.data?.plan.trial_days ?? 30}
        monthlyPriceDollars={billing.data?.v2?.enabled ? 19 : 99}
        onOpenChange={setSubscriptionOpen}
        onSubscribe={() => void startCheckout()}
      />
    </>
  );
}
