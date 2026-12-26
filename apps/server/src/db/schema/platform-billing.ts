import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

import { organization } from './auth';
import { sites } from './sites';

// Arcops platform billing is intentionally separate from the customer-owned
// Stripe revenue tables in stripe.ts. These rows describe what a workspace
// pays Arcops, never revenue collected by a customer's Product.
export const platformBillingCustomers = pgTable(
  'platform_billing_customers',
  {
    orgId: text('org_id')
      .primaryKey()
      .references(() => organization.id, { onDelete: 'cascade' }),
    stripeCustomerId: text('stripe_customer_id').notNull(),
    billingEmail: text('billing_email'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    uniqueIndex('platform_billing_customers_stripe_customer_uq').on(t.stripeCustomerId),
    unique('platform_billing_customers_org_customer_uq').on(t.orgId, t.stripeCustomerId),
  ],
);

export const platformProductEntitlements = pgTable(
  'platform_product_entitlements',
  {
    siteId: integer('site_id').primaryKey(),
    orgId: text('org_id').notNull(),
    planCode: text('plan_code').default('growth_monthly').notNull(),
    stripeCustomerId: text('stripe_customer_id').notNull(),
    stripeSubscriptionId: text('stripe_subscription_id'),
    stripePriceId: text('stripe_price_id'),
    subscriptionStatus: text('subscription_status').default('none').notNull(),
    currentPeriodStart: timestamp('current_period_start', { withTimezone: true, mode: 'date' }),
    currentPeriodEnd: timestamp('current_period_end', { withTimezone: true, mode: 'date' }),
    trialUsedAt: timestamp('trial_used_at', { withTimezone: true, mode: 'date' }),
    trialStartedAt: timestamp('trial_started_at', { withTimezone: true, mode: 'date' }),
    trialEndsAt: timestamp('trial_ends_at', { withTimezone: true, mode: 'date' }),
    cancelAtPeriodEnd: boolean('cancel_at_period_end').default(false).notNull(),
    pastDueAt: timestamp('past_due_at', { withTimezone: true, mode: 'date' }),
    graceUntil: timestamp('grace_until', { withTimezone: true, mode: 'date' }),
    checkoutAttempt: integer('checkout_attempt').default(0).notNull(),
    pendingCheckoutSessionId: text('pending_checkout_session_id'),
    pendingCheckoutExpiresAt: timestamp('pending_checkout_expires_at', {
      withTimezone: true,
      mode: 'date',
    }),
    lastStripeEventId: text('last_stripe_event_id'),
    lastStripeEventCreatedAt: timestamp('last_stripe_event_created_at', {
      withTimezone: true,
      mode: 'date',
    }),
    lastReconciledAt: timestamp('last_reconciled_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'platform_product_entitlements_org_site_fk',
    }).onDelete('cascade'),
    foreignKey({
      columns: [t.orgId, t.stripeCustomerId],
      foreignColumns: [platformBillingCustomers.orgId, platformBillingCustomers.stripeCustomerId],
      name: 'platform_product_entitlements_customer_fk',
    }).onDelete('cascade'),
    uniqueIndex('platform_product_entitlements_subscription_uq')
      .on(t.stripeSubscriptionId)
      .where(sql`${t.stripeSubscriptionId} IS NOT NULL`),
    index('idx_platform_product_entitlements_org').on(t.orgId),
    index('idx_platform_product_entitlements_status').on(t.subscriptionStatus),
    check('platform_product_entitlements_plan_ck', sql`${t.planCode} = 'growth_monthly'`),
    check('platform_product_entitlements_checkout_attempt_ck', sql`${t.checkoutAttempt} >= 0`),
    check(
      'platform_product_entitlements_status_ck',
      sql`${t.subscriptionStatus} IN (
      'none', 'trialing', 'active', 'past_due', 'canceled', 'unpaid',
      'incomplete', 'incomplete_expired', 'paused'
    )`,
    ),
    check(
      'platform_product_entitlements_period_ck',
      sql`(
      ${t.currentPeriodStart} IS NULL AND ${t.currentPeriodEnd} IS NULL
    ) OR (
      ${t.currentPeriodStart} IS NOT NULL
      AND ${t.currentPeriodEnd} IS NOT NULL
      AND ${t.currentPeriodEnd} > ${t.currentPeriodStart}
    )`,
    ),
    check(
      'platform_product_entitlements_trial_ck',
      sql`(
      ${t.trialStartedAt} IS NULL AND ${t.trialEndsAt} IS NULL
    ) OR (
      ${t.trialStartedAt} IS NOT NULL
      AND ${t.trialEndsAt} IS NOT NULL
      AND ${t.trialEndsAt} > ${t.trialStartedAt}
    )`,
    ),
    check(
      'platform_product_entitlements_grace_ck',
      sql`(
      ${t.subscriptionStatus} = 'past_due'
      AND ${t.pastDueAt} IS NOT NULL
      AND ${t.graceUntil} IS NOT NULL
      AND ${t.graceUntil} > ${t.pastDueAt}
    ) OR (
      ${t.subscriptionStatus} <> 'past_due'
      AND ${t.pastDueAt} IS NULL
      AND ${t.graceUntil} IS NULL
    )`,
    ),
    check(
      'platform_product_entitlements_pending_checkout_ck',
      sql`(${t.pendingCheckoutSessionId} IS NULL) = (${t.pendingCheckoutExpiresAt} IS NULL)`,
    ),
    check(
      'platform_product_entitlements_subscription_ck',
      sql`(
      ${t.subscriptionStatus} = 'none' AND ${t.stripeSubscriptionId} IS NULL
    ) OR (
      ${t.subscriptionStatus} <> 'none' AND ${t.stripeSubscriptionId} IS NOT NULL
    )`,
    ),
  ],
);

// Internal and design-partner access is independent from Stripe truth. A
// grant never invents a Customer, Subscription, Price, or billing event; it is
// an explicit server-side exception with its own audit and monthly period.
export const platformProductAccessGrants = pgTable(
  'platform_product_access_grants',
  {
    grantUid: text('grant_uid').primaryKey(),
    siteId: integer('site_id').notNull(),
    orgId: text('org_id').notNull(),
    kind: text('kind').notNull(),
    reason: text('reason').notNull(),
    startsAt: timestamp('starts_at', { withTimezone: true, mode: 'date' }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    revokedBy: text('revoked_by'),
    revokeReason: text('revoke_reason'),
    createdBy: text('created_by').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).defaultNow().notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'platform_product_access_grants_org_site_fk',
    }).onDelete('cascade'),
    uniqueIndex('platform_product_access_grants_open_site_uq')
      .on(t.siteId)
      .where(sql`${t.revokedAt} IS NULL`),
    index('idx_platform_product_access_grants_org').on(t.orgId),
    index('idx_platform_product_access_grants_site_period').on(t.siteId, t.startsAt, t.expiresAt),
    check(
      'platform_product_access_grants_kind_ck',
      sql`${t.kind} IN ('internal', 'complimentary')`,
    ),
    check(
      'platform_product_access_grants_reason_ck',
      sql`char_length(${t.reason}) BETWEEN 1 AND 500`,
    ),
    check(
      'platform_product_access_grants_actor_ck',
      sql`char_length(${t.createdBy}) BETWEEN 1 AND 200`,
    ),
    check('platform_product_access_grants_period_ck', sql`${t.expiresAt} > ${t.startsAt}`),
    check(
      'platform_product_access_grants_revoke_ck',
      sql`(
      ${t.revokedAt} IS NULL
      AND ${t.revokedBy} IS NULL
      AND ${t.revokeReason} IS NULL
    ) OR (
      ${t.revokedAt} IS NOT NULL
      AND ${t.revokedAt} >= ${t.createdAt}
      AND ${t.revokedBy} IS NOT NULL
      AND ${t.revokeReason} IS NOT NULL
      AND char_length(${t.revokedBy}) BETWEEN 1 AND 200
      AND char_length(${t.revokeReason}) BETWEEN 1 AND 500
    )`,
    ),
  ],
);

export const platformBillingEvents = pgTable(
  'platform_billing_events',
  {
    id: serial('id').primaryKey(),
    stripeEventId: text('stripe_event_id').notNull(),
    eventType: text('event_type').notNull(),
    eventCreatedAt: timestamp('event_created_at', { withTimezone: true, mode: 'date' }).notNull(),
    livemode: boolean('livemode').notNull(),
    status: text('status').default('processing').notNull(),
    orgId: text('org_id'),
    siteId: integer('site_id'),
    stripeSubscriptionId: text('stripe_subscription_id'),
    payloadJson: jsonb('payload_json'),
    errorCode: text('error_code'),
    attempts: integer('attempts').default(1).notNull(),
    receivedAt: timestamp('received_at', { withTimezone: true, mode: 'date' })
      .defaultNow()
      .notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true, mode: 'date' }),
  },
  (t) => [
    uniqueIndex('platform_billing_events_stripe_event_uq').on(t.stripeEventId),
    index('idx_platform_billing_events_received').on(t.receivedAt),
    index('idx_platform_billing_events_site_received').on(t.siteId, t.receivedAt),
    foreignKey({
      columns: [t.orgId, t.siteId],
      foreignColumns: [sites.orgId, sites.id],
      name: 'platform_billing_events_org_site_fk',
    }).onDelete('set null'),
    check(
      'platform_billing_events_status_ck',
      sql`${t.status} IN ('processing', 'processed', 'ignored', 'failed', 'rejected')`,
    ),
    check('platform_billing_events_attempts_ck', sql`${t.attempts} >= 1`),
  ],
);
