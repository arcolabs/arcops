import {
  pgTable,
  serial,
  integer,
  text,
  timestamp,
  boolean,
  jsonb,
  uniqueIndex,
  index,
  foreignKey,
} from 'drizzle-orm/pg-core';
import { sites } from './sites';
import { productAccounts, productUsers } from './growth';
import { stripeAccountOwnership } from './stripe-v2';

export const stripeCustomers = pgTable(
  'stripe_customers',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    ownershipId: integer('ownership_id').references(() => stripeAccountOwnership.id, {
      onDelete: 'set null',
    }),
    stripeCustomerId: text('stripe_customer_id').notNull(),
    email: text('email'),
    emailHash: text('email_hash'),
    productUserId: integer('product_user_id'),
    productAccountId: integer('product_account_id'),
    firstVisitorId: text('first_visitor_id'),
    firstSessionId: text('first_session_id'),
    firstUtmSource: text('first_utm_source'),
    firstUtmMedium: text('first_utm_medium'),
    firstUtmCampaign: text('first_utm_campaign'),
    firstReferrerDomain: text('first_referrer_domain'),
    firstLandingPath: text('first_landing_path'),
    lastUtmSource: text('last_utm_source'),
    lastUtmMedium: text('last_utm_medium'),
    lastUtmCampaign: text('last_utm_campaign'),
    lastReferrerDomain: text('last_referrer_domain'),
    lastLandingPath: text('last_landing_path'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    lastStripeEventId: text('last_stripe_event_id'),
  },
  (t) => [
    uniqueIndex('stripe_customers_site_customer_uq').on(t.siteId, t.stripeCustomerId),
    index('idx_customers_site_email_hash').on(t.siteId, t.emailHash),
    index('idx_customers_site_product_user').on(t.siteId, t.productUserId),
    index('idx_customers_site_product_account').on(t.siteId, t.productAccountId),
    index('idx_stripe_customers_site_ownership').on(t.siteId, t.ownershipId),
    foreignKey({
      columns: [t.siteId, t.productUserId],
      foreignColumns: [productUsers.siteId, productUsers.id],
      name: 'stripe_customers_site_product_user_fk',
    }),
    foreignKey({
      columns: [t.siteId, t.productAccountId],
      foreignColumns: [productAccounts.siteId, productAccounts.id],
      name: 'stripe_customers_site_product_account_fk',
    }),
  ],
);

export const stripeSubscriptions = pgTable(
  'stripe_subscriptions',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    ownershipId: integer('ownership_id').references(() => stripeAccountOwnership.id, {
      onDelete: 'set null',
    }),
    stripeSubscriptionId: text('stripe_subscription_id').notNull(),
    stripeCustomerId: text('stripe_customer_id'),
    status: text('status'),
    planAmountCents: integer('plan_amount_cents'),
    planInterval: text('plan_interval'),
    planIntervalCount: integer('plan_interval_count'),
    mrrCents: integer('mrr_cents'),
    currentPeriodStart: timestamp('current_period_start', { withTimezone: true, mode: 'date' }),
    currentPeriodEnd: timestamp('current_period_end', { withTimezone: true, mode: 'date' }),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }),
    canceledAt: timestamp('canceled_at', { withTimezone: true, mode: 'date' }),
    trialEnd: timestamp('trial_end', { withTimezone: true, mode: 'date' }),
    cancelAtPeriodEnd: boolean('cancel_at_period_end').default(false).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    lastStripeEventId: text('last_stripe_event_id'),
  },
  (t) => [
    // Stripe IDs are unique per site, not globally: a legacy double-bound
    // Stripe account can legitimately feed two sites, and a global conflict
    // target would silently merge the second site's money into the first.
    uniqueIndex('stripe_subscriptions_site_subscription_uq').on(t.siteId, t.stripeSubscriptionId),
    index('idx_subscriptions_site_status').on(t.siteId, t.status),
    index('idx_subscriptions_customer').on(t.stripeCustomerId),
    index('idx_stripe_subscriptions_site_ownership').on(t.siteId, t.ownershipId),
  ],
);

export const stripeInvoices = pgTable(
  'stripe_invoices',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    ownershipId: integer('ownership_id').references(() => stripeAccountOwnership.id, {
      onDelete: 'set null',
    }),
    stripeInvoiceId: text('stripe_invoice_id').notNull(),
    stripeCustomerId: text('stripe_customer_id'),
    stripeSubscriptionId: text('stripe_subscription_id'),
    stripePaymentIntentId: text('stripe_payment_intent_id'),
    amountPaidCents: integer('amount_paid_cents'),
    amountDueCents: integer('amount_due_cents'),
    status: text('status'),
    billingReason: text('billing_reason'),
    periodStart: timestamp('period_start', { withTimezone: true, mode: 'date' }),
    periodEnd: timestamp('period_end', { withTimezone: true, mode: 'date' }),
    paidAt: timestamp('paid_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    lastStripeEventId: text('last_stripe_event_id'),
  },
  (t) => [
    uniqueIndex('stripe_invoices_site_invoice_uq').on(t.siteId, t.stripeInvoiceId),
    index('idx_invoices_site_paid').on(t.siteId, t.paidAt),
    index('idx_invoices_subscription').on(t.stripeSubscriptionId),
    index('idx_invoices_site_pi').on(t.siteId, t.stripePaymentIntentId),
    index('idx_stripe_invoices_site_ownership').on(t.siteId, t.ownershipId),
  ],
);

export const stripeCharges = pgTable(
  'stripe_charges',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    ownershipId: integer('ownership_id').references(() => stripeAccountOwnership.id, {
      onDelete: 'set null',
    }),
    stripeChargeId: text('stripe_charge_id').notNull(),
    stripePaymentIntentId: text('stripe_payment_intent_id'),
    stripeInvoiceId: text('stripe_invoice_id'),
    stripeCustomerId: text('stripe_customer_id'),
    amountCents: integer('amount_cents').notNull(),
    currency: text('currency').default('usd'),
    productType: text('product_type'),
    status: text('status'),
    capturedAt: timestamp('captured_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    lastStripeEventId: text('last_stripe_event_id'),
  },
  (t) => [
    uniqueIndex('stripe_charges_site_charge_uq').on(t.siteId, t.stripeChargeId),
    index('idx_charges_site_captured').on(t.siteId, t.capturedAt),
    index('idx_charges_site_type_captured').on(t.siteId, t.productType, t.capturedAt),
    index('idx_charges_site_customer').on(t.siteId, t.stripeCustomerId),
    index('idx_charges_invoice').on(t.stripeInvoiceId),
    index('idx_charges_site_status_captured').on(t.siteId, t.status, t.capturedAt),
    index('idx_stripe_charges_site_ownership').on(t.siteId, t.ownershipId),
  ],
);

export const stripeRefunds = pgTable(
  'stripe_refunds',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    ownershipId: integer('ownership_id').references(() => stripeAccountOwnership.id, {
      onDelete: 'set null',
    }),
    stripeRefundId: text('stripe_refund_id').notNull(),
    stripeChargeId: text('stripe_charge_id'),
    amountCents: integer('amount_cents').notNull(),
    kind: text('kind'),
    // Stripe refund status (succeeded / pending / failed / canceled). NULL on
    // legacy rows (backfilled to 'succeeded' in migration 0009). Only 'succeeded'
    // refunds reduce net revenue. Synthetic dispute rows (kind = dispute_*) leave
    // this NULL — they're filtered by `kind`, not status.
    status: text('status'),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    lastStripeEventId: text('last_stripe_event_id'),
  },
  (t) => [
    uniqueIndex('stripe_refunds_site_refund_uq').on(t.siteId, t.stripeRefundId),
    index('idx_refunds_charge').on(t.stripeChargeId),
    // Revenue + overview sum refunds by (site_id, created_at); without this the
    // only refund index is on stripe_charge_id, forcing a seq scan per load.
    index('idx_refunds_site_created').on(t.siteId, t.createdAt),
    index('idx_stripe_refunds_site_ownership').on(t.siteId, t.ownershipId),
  ],
);

export const stripeWebhookEvents = pgTable(
  'stripe_webhook_events',
  {
    id: serial('id').primaryKey(),
    siteId: integer('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'cascade' }),
    ownershipId: integer('ownership_id').references(() => stripeAccountOwnership.id, {
      onDelete: 'set null',
    }),
    stripeEventId: text('stripe_event_id').notNull(),
    eventType: text('event_type'),
    status: text('status'),
    payloadJson: jsonb('payload_json'),
    error: text('error'),
    receivedAt: timestamp('received_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    uniqueIndex('stripe_webhook_events_site_event_uq').on(t.siteId, t.stripeEventId),
    index('idx_webhook_events_site_received').on(t.siteId, t.receivedAt),
    index('idx_stripe_webhook_events_site_ownership').on(t.siteId, t.ownershipId),
  ],
);
