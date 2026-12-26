// Row shapes for the migration #22 tables. These mirror what better-sqlite3
// returns from `db.prepare(...).get()` / `.all()` — all columns nullable
// unless the migration declared NOT NULL, because SQLite will return null
// for any column the writer left unset.
//
// See docs/revenue-analytics-plan.md for the full data model and the
// classification matrix that drives `ChargeProductType`.

export type SubscriptionStatus =
  | 'active'
  | 'past_due'
  | 'canceled'
  | 'incomplete'
  | 'incomplete_expired'
  | 'trialing'
  | 'unpaid'
  | 'paused'
  // Arcops-only: no longer present in the site's bound Stripe account (re-bound or deleted).
  | 'detached';

export type PlanInterval = 'day' | 'week' | 'month' | 'year';

export type InvoiceStatus = 'draft' | 'open' | 'paid' | 'void' | 'uncollectible';

export type InvoiceBillingReason =
  | 'subscription_create'
  | 'subscription_cycle'
  | 'subscription_update'
  | 'subscription_threshold'
  | 'subscription'
  | 'manual'
  | 'upcoming'
  | 'quote_accept';

// Product classification is derived at write time from charge + invoice + PI
// metadata per the matrix in docs/revenue-analytics-plan.md. `unclassified`
// is the fallback that triggers an alert so unknown Stripe flows surface as
// signal rather than silently misclassifying.
export type ChargeProductType =
  | 'subscription_new'
  | 'subscription_renewal'
  | 'subscription_proration'
  | 'topup'
  | 'one_time'
  | 'unclassified';

export type RefundKind = 'refund' | 'dispute_withdrawn' | 'dispute_reversed' | 'dispute_lost';

export type WebhookEventStatus = 'pending' | 'processed' | 'failed' | 'ignored';

export type BackfillStatus = 'pending' | 'running' | 'completed' | 'failed';

export interface StripeCustomerRow {
  id: number;
  site_id: number;
  stripe_customer_id: string;
  email: string | null;
  email_hash: string | null;
  first_visitor_id: string | null;
  first_session_id: string | null;
  first_utm_source: string | null;
  first_utm_medium: string | null;
  first_utm_campaign: string | null;
  first_referrer_domain: string | null;
  first_landing_path: string | null;
  last_utm_source: string | null;
  last_utm_medium: string | null;
  last_utm_campaign: string | null;
  last_referrer_domain: string | null;
  last_landing_path: string | null;
  created_at: string;
  updated_at: string;
  last_stripe_event_id: string | null;
}

export interface StripeSubscriptionRow {
  id: number;
  site_id: number;
  stripe_subscription_id: string;
  stripe_customer_id: string | null;
  status: SubscriptionStatus | null;
  plan_amount_cents: number | null;
  plan_interval: PlanInterval | null;
  plan_interval_count: number | null;
  mrr_cents: number | null;
  current_period_start: string | null;
  current_period_end: string | null;
  started_at: string | null;
  canceled_at: string | null;
  trial_end: string | null;
  cancel_at_period_end: number;
  created_at: string;
  updated_at: string;
  last_stripe_event_id: string | null;
}

export interface StripeInvoiceRow {
  id: number;
  site_id: number;
  stripe_invoice_id: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  amount_paid_cents: number | null;
  amount_due_cents: number | null;
  status: InvoiceStatus | null;
  billing_reason: InvoiceBillingReason | null;
  period_start: string | null;
  period_end: string | null;
  paid_at: string | null;
  created_at: string;
  updated_at: string;
  last_stripe_event_id: string | null;
}

export interface StripeChargeRow {
  id: number;
  site_id: number;
  stripe_charge_id: string;
  stripe_payment_intent_id: string | null;
  stripe_invoice_id: string | null;
  stripe_customer_id: string | null;
  amount_cents: number;
  currency: string;
  product_type: ChargeProductType | null;
  captured_at: string | null;
  created_at: string;
  updated_at: string;
  last_stripe_event_id: string | null;
}

export interface StripeRefundRow {
  id: number;
  site_id: number;
  stripe_refund_id: string;
  stripe_charge_id: string | null;
  amount_cents: number;
  kind: RefundKind | null;
  reason: string | null;
  created_at: string;
  last_stripe_event_id: string | null;
}

export interface StripeWebhookEventRow {
  id: number;
  site_id: number;
  stripe_event_id: string;
  event_type: string | null;
  status: WebhookEventStatus | null;
  payload_json: string | null;
  error: string | null;
  received_at: string;
  processed_at: string | null;
}

// Backfill cursor lives in sites.stripe_backfill_cursor as JSON. Each field
// is the last-processed Stripe object ID for that stream, used as
// `starting_after` on resume. null = not started or stream complete.
export interface BackfillCursor {
  customers_after: string | null;
  subscriptions_after: string | null;
  invoices_after: string | null;
  charges_after: string | null;
  refunds_after: string | null;
  disputes_after: string | null;
}

// Normalize any Stripe plan into monthly MRR cents. Keep in sync with the
// "Derived metrics" section of the plan — daily/weekly/monthly/yearly are
// the only intervals Stripe exposes.
export function mrrCentsFromPlan(
  amountCents: number,
  interval: PlanInterval,
  intervalCount: number,
): number {
  const count = intervalCount > 0 ? intervalCount : 1;
  switch (interval) {
    case 'month':
      return Math.round(amountCents / count);
    case 'year':
      return Math.round(amountCents / (12 * count));
    case 'week':
      return Math.round((amountCents * 52) / 12 / count);
    case 'day':
      return Math.round((amountCents * 365) / 12 / count);
    default:
      return 0;
  }
}
