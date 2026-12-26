import type Stripe from 'stripe';
import type { ChargeProductType } from './stripe-types';

// Implements the 9-rule product classification matrix from
// docs/revenue-analytics-plan.md. Evaluated in order, first match wins.
// `unclassified` is the deliberate fallback — it means an unknown Stripe
// flow reached us, and the caller is expected to surface it as an alert
// rather than silently eat the row.
//
// Rules 5-8 in the plan collapse here because Stripe auto-copies metadata
// from checkout.session.payment_intent_data.metadata onto the resulting
// PaymentIntent. Any "metadata.type = topup" set at the Checkout Session
// level shows up on the PI, so a single PI-metadata check covers both.

export interface ClassifyInput {
  invoice?: Stripe.Invoice | null;
  paymentIntent?: Stripe.PaymentIntent | null;
  // Stored copy when we don't have the live Stripe object — event-time
  // handler may only have the invoice ID, not the full invoice.
  storedInvoice?: {
    billing_reason: string | null;
    stripe_subscription_id: string | null;
  } | null;
}

export function classifyCharge(input: ClassifyInput): ChargeProductType {
  const invoice = input.invoice;
  const stored = input.storedInvoice;
  const pi = input.paymentIntent;

  // Rules 1-4: invoice-driven. Prefer the live invoice object if present,
  // otherwise fall back to the stored row from a prior invoice event.
  // Webhook payload shape depends on the API version configured on the
  // endpoint. Older versions expose `invoice.subscription` directly;
  // newer versions nest it under `invoice.parent.subscription_details`.
  // We read both — SDK types only know the newer one.
  const billingReason = invoice?.billing_reason ?? stored?.billing_reason ?? null;
  const invAny = invoice as any;
  const subFromNewShape = invAny?.parent?.subscription_details?.subscription;
  const subFromOldShape = invAny?.subscription;
  const subRef = subFromNewShape ?? subFromOldShape ?? null;
  const subscriptionId = subRef
    ? typeof subRef === 'string'
      ? subRef
      : subRef.id
    : (stored?.stripe_subscription_id ?? null);

  if (billingReason) {
    switch (billingReason) {
      case 'subscription_create':
        return 'subscription_new';
      case 'subscription_cycle':
        return 'subscription_renewal';
      case 'subscription_update':
        return 'subscription_proration';
      case 'manual':
        // Manual invoice with no subscription = one-time charge via
        // `invoices.create`. Manual invoice WITH a subscription is an
        // edge case (API-issued mid-cycle charge) — flag as unclassified
        // so we see it in monitoring rather than guess.
        return subscriptionId ? 'unclassified' : 'one_time';
      default:
        // subscription_threshold, quote_accept, subscription (generic) —
        // treat as renewal for revenue purposes; these are all sub-driven.
        return 'subscription_renewal';
    }
  }

  // Rules 5-8: no invoice. Use PI metadata — Stripe propagates Checkout
  // Session payment_intent_data.metadata onto the PI, so this single
  // check covers both direct-PI topups and Checkout-Session topups.
  if (pi) {
    const type = pi.metadata?.type;
    if (type === 'topup') return 'topup';
    return 'one_time';
  }

  // Rule 9: fallback. Event-time handler may hit this when the invoice
  // arrives before the charge OR when we haven't fetched the PI yet.
  // Reconcile will re-run classification later once we have the parent.
  return 'unclassified';
}
