import Stripe from 'stripe';
import crypto from 'crypto';
import {
  mrrCentsFromPlan,
  type PlanInterval,
  type SubscriptionStatus,
  type InvoiceStatus,
  type InvoiceBillingReason,
} from './stripe-types';
import { classifyCharge } from './stripe-classify';
import { db as globalDb } from './db';
import type { DBOrTx } from '@/db/types';
import {
  productUsers,
  productUserVisitors,
  sessions,
  stripeCustomers,
  stripeSubscriptions,
  stripeInvoices,
  stripeCharges,
  stripeRefunds,
  visitorEmails,
} from '@/db/schema';
import { and, asc, desc, eq, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import { emitSiteEvent } from './events/emit';
import { resolveEventIdentity, upsertProductIdentity } from './growth/identity';
import { parseStripeGrowthIdentityMetadata } from './growth/stripe-metadata';
import {
  extractStripeObjectAppTag,
  resolveSiteStripeContext,
  stripeObjectMatchesSite,
  type SiteStripeContext,
} from './stripe-app-isolation';

// Dispatcher for Stripe webhook events + reconcile passes. Each handler
// is an idempotent upsert keyed by stable Stripe ID (customer/subscription/
// charge/invoice/refund). On CONFLICT we refresh mutable state but protect
// the first-touch attribution fields on stripe_customers via COALESCE so
// later `customer.updated` events don't overwrite the visitor_id that was
// captured when the customer was first seen.
//
// Ordering is not enforced: Stripe delivers at-least-once and out-of-order,
// so `customer.updated` arriving before `customer.created` should still
// leave the row in a correct state.

export type DispatchResult =
  | { status: 'processed' }
  | { status: 'ignored'; reason: string }
  | { status: 'failed'; error: string };

export interface StripeAppRunTracking {
  rejectedInvoiceIds?: Set<string>;
  rejectedPaymentIntentIds?: Set<string>;
  rejectedChargeIds?: Set<string>;
  piAppTagCache?: Map<string, string | null>;
  chargeInvoiceAppTagCache?: Map<
    string,
    { invoiceId: string | null; appTag: string | null; invoice?: Stripe.Invoice | null }
  >;
  chargeAppTagCache?: Map<string, string | null>;
}

export interface StripeRouterOptions {
  siteStripeContext?: SiteStripeContext | null;
  stripeClient?: Stripe;
  runTracking?: StripeAppRunTracking;
  fetchPiOnPrimary?: boolean;
  ownershipId?: number | null;
}

export interface StripeUpsertResult {
  applied: boolean;
  reason?: 'stripe_app_mismatch' | 'site_not_found' | 'dispute_warning_ignored';
}

async function ensureSiteStripeContext(
  db: DBOrTx,
  siteId: number,
  provided?: SiteStripeContext | null,
): Promise<SiteStripeContext | null> {
  if (provided !== undefined) return provided;
  return resolveSiteStripeContext(db, siteId);
}

async function isCustomerReferencedForSite(
  db: DBOrTx,
  siteId: number,
  stripeCustomerId: string,
): Promise<boolean> {
  const [chargeHit] = await db
    .select({ id: stripeCharges.id })
    .from(stripeCharges)
    .where(
      and(eq(stripeCharges.siteId, siteId), eq(stripeCharges.stripeCustomerId, stripeCustomerId)),
    )
    .limit(1);
  if (chargeHit) return true;

  const [subHit] = await db
    .select({ id: stripeSubscriptions.id })
    .from(stripeSubscriptions)
    .where(
      and(
        eq(stripeSubscriptions.siteId, siteId),
        eq(stripeSubscriptions.stripeCustomerId, stripeCustomerId),
      ),
    )
    .limit(1);
  if (subHit) return true;

  const [invHit] = await db
    .select({ id: stripeInvoices.id })
    .from(stripeInvoices)
    .where(
      and(eq(stripeInvoices.siteId, siteId), eq(stripeInvoices.stripeCustomerId, stripeCustomerId)),
    )
    .limit(1);
  return Boolean(invHit);
}

async function isChargePresentForSite(
  db: DBOrTx,
  siteId: number,
  stripeChargeId: string,
): Promise<boolean> {
  const [hit] = await db
    .select({ id: stripeCharges.id })
    .from(stripeCharges)
    .where(and(eq(stripeCharges.siteId, siteId), eq(stripeCharges.stripeChargeId, stripeChargeId)))
    .limit(1);
  return Boolean(hit);
}

async function isChargeOwnedBySiblingSite(
  db: DBOrTx,
  siblingSiteIds: number[],
  stripeChargeId: string,
): Promise<boolean> {
  if (siblingSiteIds.length === 0) return false;
  const [hit] = await db
    .select({ id: stripeCharges.id })
    .from(stripeCharges)
    .where(
      and(
        inArray(stripeCharges.siteId, siblingSiteIds),
        eq(stripeCharges.stripeChargeId, stripeChargeId),
      ),
    )
    .limit(1);
  return Boolean(hit);
}

async function isInvoiceOwnedBySiblingSite(
  db: DBOrTx,
  siblingSiteIds: number[],
  invoiceId: string | null,
  piId: string | null,
): Promise<boolean> {
  if (siblingSiteIds.length === 0) return false;
  const filters: SQL[] = [];
  if (invoiceId) filters.push(eq(stripeInvoices.stripeInvoiceId, invoiceId));
  if (piId) filters.push(eq(stripeInvoices.stripePaymentIntentId, piId));
  if (filters.length === 0) return false;
  const [hit] = await db
    .select({ id: stripeInvoices.id })
    .from(stripeInvoices)
    .where(and(inArray(stripeInvoices.siteId, siblingSiteIds), or(...filters)))
    .limit(1);
  return Boolean(hit);
}

async function resolvePiFromStripe(
  piId: string,
  stripeClient?: Stripe,
  runTracking?: StripeAppRunTracking,
): Promise<{ appTag: string | null; paymentIntent: Stripe.PaymentIntent | null }> {
  if (runTracking?.piAppTagCache?.has(piId)) {
    return { appTag: runTracking.piAppTagCache.get(piId) ?? null, paymentIntent: null };
  }
  if (!stripeClient?.paymentIntents?.retrieve) {
    return { appTag: null, paymentIntent: null };
  }
  try {
    const pi = await stripeClient.paymentIntents.retrieve(piId);
    const appTag = extractStripeObjectAppTag(pi);
    runTracking?.piAppTagCache?.set(piId, appTag);
    return { appTag, paymentIntent: pi };
  } catch {
    return { appTag: null, paymentIntent: null };
  }
}

async function resolveSubscriptionTagFromInvoice(
  inv: unknown,
  stripeClient?: Stripe,
): Promise<string | null> {
  if (!inv || typeof inv !== 'object' || !stripeClient?.subscriptions?.retrieve) return null;
  const invAny = inv as Record<string, any>;
  const subRef = invAny.parent?.subscription_details?.subscription ?? invAny.subscription ?? null;
  const subId = typeof subRef === 'string' ? subRef : null;
  if (!subId) return null;
  try {
    const sub = await stripeClient.subscriptions.retrieve(subId);
    return extractStripeObjectAppTag(sub);
  } catch {
    return null;
  }
}

async function resolveInvoiceFromStripe(
  invoiceId: string | null,
  piId: string | null,
  stripeClient?: Stripe,
): Promise<{ invoice: Stripe.Invoice | null; appTag: string | null }> {
  if (!stripeClient) return { invoice: null, appTag: null };
  try {
    if (invoiceId && stripeClient.invoices?.retrieve) {
      const inv = await stripeClient.invoices.retrieve(invoiceId);
      const tag =
        extractStripeObjectAppTag(inv) ??
        (await resolveSubscriptionTagFromInvoice(inv, stripeClient));
      return { invoice: inv, appTag: tag };
    }
    if (piId && stripeClient.invoicePayments?.list) {
      const list = await stripeClient.invoicePayments.list({
        payment: { type: 'payment_intent', payment_intent: piId },
        expand: ['data.invoice'],
        limit: 1,
      });
      const inv = list.data?.[0]?.invoice;
      if (inv && typeof inv === 'object') {
        const tag =
          extractStripeObjectAppTag(inv) ??
          (await resolveSubscriptionTagFromInvoice(inv, stripeClient));
        return { invoice: inv as Stripe.Invoice, appTag: tag };
      }
    }
  } catch {
    // Non-fatal — fall back to DB state or default handling.
  }
  return { invoice: null, appTag: null };
}

async function resolveChargeAppTagFromStripe(
  chargeId: string,
  stripeClient?: Stripe,
): Promise<string | null> {
  if (!stripeClient?.charges?.retrieve) return null;
  try {
    const ch = await stripeClient.charges.retrieve(chargeId, { expand: ['payment_intent'] });
    const directTag = extractStripeObjectAppTag(ch);
    if (directTag !== null) return directTag;

    const chAny = ch as any;
    const invoiceRef = chAny.invoice ?? null;
    const invoiceId = invoiceRef
      ? typeof invoiceRef === 'string'
        ? invoiceRef
        : (invoiceRef.id ?? null)
      : null;
    const piId = ch.payment_intent
      ? typeof ch.payment_intent === 'string'
        ? ch.payment_intent
        : ch.payment_intent.id
      : null;
    const invRes = await resolveInvoiceFromStripe(invoiceId, piId, stripeClient);
    return invRes.appTag;
  } catch {
    return null;
  }
}

async function evaluateChargeLinkedObjectForSite(
  db: DBOrTx,
  siteId: number,
  obj: unknown,
  chargeId: string | null,
  ctx: SiteStripeContext,
  options?: StripeRouterOptions & { parentChargeMatched?: boolean },
): Promise<boolean> {
  const appTag = extractStripeObjectAppTag(obj);
  if (appTag !== null) {
    return stripeObjectMatchesSite({
      siteDomain: ctx.siteDomain,
      appAliases: ctx.appAliases,
      isPrimarySiteForAccount: ctx.isPrimarySiteForAccount,
      objectAppTag: appTag,
    });
  }

  if (options?.parentChargeMatched) return true;

  if (!ctx.isPrimarySiteForAccount) {
    if (!chargeId) return false;
    return isChargePresentForSite(db, siteId, chargeId);
  }

  if (chargeId && options?.runTracking?.rejectedChargeIds?.has(chargeId)) {
    return false;
  }

  if (chargeId && ctx.sharedSiteIds.length > 1) {
    if (await isChargePresentForSite(db, siteId, chargeId)) return true;
    const siblingSiteIds = ctx.sharedSiteIds.filter((id) => id !== siteId);
    if (await isChargeOwnedBySiblingSite(db, siblingSiteIds, chargeId)) {
      return false;
    }
    const cachedChargeTag = options?.runTracking?.chargeAppTagCache?.get(chargeId) ?? null;
    if (
      cachedChargeTag !== null &&
      !stripeObjectMatchesSite({
        siteDomain: ctx.siteDomain,
        appAliases: ctx.appAliases,
        isPrimarySiteForAccount: ctx.isPrimarySiteForAccount,
        objectAppTag: cachedChargeTag,
      })
    ) {
      return false;
    }
    if (
      options?.stripeClient &&
      options.fetchPiOnPrimary &&
      !options?.runTracking?.chargeAppTagCache?.has(chargeId)
    ) {
      const chTag = await resolveChargeAppTagFromStripe(chargeId, options.stripeClient);
      options?.runTracking?.chargeAppTagCache?.set(chargeId, chTag);
      if (
        chTag !== null &&
        !stripeObjectMatchesSite({
          siteDomain: ctx.siteDomain,
          appAliases: ctx.appAliases,
          isPrimarySiteForAccount: ctx.isPrimarySiteForAccount,
          objectAppTag: chTag,
        })
      ) {
        return false;
      }
    }
  }

  return true;
}

function toDate(unix: number | null | undefined): Date | null {
  if (!unix) return null;
  return new Date(unix * 1000);
}

function sha256Lower(input: string): string {
  return crypto.createHash('sha256').update(input.toLowerCase()).digest('hex');
}

type SessionSnapshot = {
  sessionId: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  referrerDomain: string | null;
  landingPath: string | null;
};

interface Attribution {
  visitorId: string | null;
  first: SessionSnapshot;
  last: SessionSnapshot;
}

const EMPTY_SNAPSHOT: SessionSnapshot = {
  sessionId: null,
  utmSource: null,
  utmMedium: null,
  utmCampaign: null,
  referrerDomain: null,
  landingPath: null,
};

function snapshotFromSession(
  row: typeof sessions.$inferSelect | null | undefined,
  fallbackSessionId: string | null = null,
): SessionSnapshot {
  if (!row) {
    return fallbackSessionId ? { ...EMPTY_SNAPSHOT, sessionId: fallbackSessionId } : EMPTY_SNAPSHOT;
  }
  return {
    sessionId: row.id,
    utmSource: row.utmSource ?? null,
    utmMedium: row.utmMedium ?? null,
    utmCampaign: row.utmCampaign ?? null,
    referrerDomain: row.referrerDomain ?? null,
    landingPath: row.entryPage ?? null,
  };
}

// Attribution extraction resolves TWO distinct sessions for a Stripe
// customer:
//
//   last  = the signal at the conversion moment (checkout session, or the
//           most-recent session we have for this visitor). Gets written to
//           last_*.
//   first = the visitor's earliest known session, i.e. acquisition.
//           Gets written to first_*.
//
// Previously both tuples came from the same resolved session — meaning a
// visitor who landed via Google day 1 and converted via an email link day
// 30 would have first_utm_source='email' (wrong) because the checkout
// session overwrote both. Downstream consumers (overview.ts joining
// sessions ON first_session_id, revenue-journey pulling country/browser
// from first_session_id) read first-touch-shaped data out of a last-touch
// row. Splitting the resolution fixes that without changing the schema.
async function extractAttribution(
  db: DBOrTx,
  siteId: number,
  metadata: Stripe.Metadata | null | undefined,
  email: string | null | undefined,
): Promise<Attribution> {
  const metaVisitor = metadata?.ts_visitor_id || null;
  const metaSession = metadata?.ts_session_id || null;

  let lastRow: typeof sessions.$inferSelect | null = null;
  let firstRow: typeof sessions.$inferSelect | null = null;
  let resolvedVisitorId: string | null = metaVisitor;

  // ── Resolve last-touch (live / most-recent session) ────────────────────
  if (metaSession) {
    const [row] = await db
      .select()
      .from(sessions)
      .where(and(eq(sessions.id, metaSession), eq(sessions.siteId, siteId)));
    lastRow = row ?? null;
    // Trust the session row over any (possibly mismatched) metadata visitor_id.
    if (lastRow) resolvedVisitorId = lastRow.visitorId;
  }
  if (!lastRow && metaVisitor) {
    const [row] = await db
      .select()
      .from(sessions)
      .where(and(eq(sessions.siteId, siteId), eq(sessions.visitorId, metaVisitor)))
      .orderBy(desc(sessions.startedAt))
      .limit(1);
    lastRow = row ?? null;
  }

  // ── Email fallback (auto-bridge) ───────────────────────────────────────
  // Catches customers whose Stripe Checkout flow didn't inject ts_* metadata
  // but whose browser has since called ts.identify({ email }). Only fires
  // when we have zero tracker signal — crossing visitor streams via email
  // while metadata is present is full-P0 cross-device territory.
  //
  // Without a live-session context, last-touch == first-touch == earliest
  // session. firstRow is set here and reused below to save a query.
  if (!lastRow && !metaVisitor && email) {
    const emailHash = sha256Lower(email);
    const [bound] = await db
      .select({ visitorId: visitorEmails.visitorId })
      .from(visitorEmails)
      .where(and(eq(visitorEmails.siteId, siteId), eq(visitorEmails.emailHash, emailHash)))
      .orderBy(visitorEmails.firstSeenAt)
      .limit(1);
    if (bound?.visitorId) {
      resolvedVisitorId = bound.visitorId;
    } else {
      const [userByEmail] = await db
        .select({ id: productUsers.id, firstVisitorId: productUsers.firstVisitorId })
        .from(productUsers)
        .where(and(eq(productUsers.siteId, siteId), eq(productUsers.emailHash, emailHash)))
        .orderBy(asc(productUsers.firstSeenAt))
        .limit(1);
      if (userByEmail?.firstVisitorId) {
        resolvedVisitorId = userByEmail.firstVisitorId;
      } else if (userByEmail?.id) {
        const [vLink] = await db
          .select({ visitorId: productUserVisitors.visitorId })
          .from(productUserVisitors)
          .where(
            and(
              eq(productUserVisitors.siteId, siteId),
              eq(productUserVisitors.productUserId, userByEmail.id),
            ),
          )
          .orderBy(asc(productUserVisitors.firstSeenAt))
          .limit(1);
        if (vLink?.visitorId) resolvedVisitorId = vLink.visitorId;
      }
    }
    if (resolvedVisitorId) {
      const [row] = await db
        .select()
        .from(sessions)
        .where(and(eq(sessions.siteId, siteId), eq(sessions.visitorId, resolvedVisitorId)))
        .orderBy(sessions.startedAt)
        .limit(1);
      lastRow = row ?? null;
      firstRow = row ?? null;
    }
  }

  // ── Resolve first-touch (earliest session for the resolved visitor) ────
  // Skip if firstRow is already set by the email path. Otherwise, if we
  // know the visitor, look up their earliest session — even when we also
  // have a lastRow, because lastRow is usually the checkout session and
  // different from the visitor's acquisition session in any multi-session
  // journey.
  if (!firstRow && resolvedVisitorId) {
    const [row] = await db
      .select()
      .from(sessions)
      .where(and(eq(sessions.siteId, siteId), eq(sessions.visitorId, resolvedVisitorId)))
      .orderBy(sessions.startedAt)
      .limit(1);
    firstRow = row ?? null;
  }

  return {
    visitorId: resolvedVisitorId,
    last: snapshotFromSession(lastRow, metaSession),
    first: snapshotFromSession(firstRow),
  };
}

export async function upsertCustomer(
  db: DBOrTx,
  siteId: number,
  customer: Stripe.Customer,
  eventId: string | null,
  options?: StripeRouterOptions,
): Promise<StripeUpsertResult> {
  const ctx = await ensureSiteStripeContext(db, siteId, options?.siteStripeContext);
  if (!ctx) return { applied: false, reason: 'site_not_found' };

  const appTag = extractStripeObjectAppTag(customer);
  if (appTag !== null) {
    if (
      !stripeObjectMatchesSite({
        siteDomain: ctx.siteDomain,
        appAliases: ctx.appAliases,
        isPrimarySiteForAccount: ctx.isPrimarySiteForAccount,
        objectAppTag: appTag,
      })
    ) {
      return { applied: false, reason: 'stripe_app_mismatch' };
    }
  } else if (!ctx.isPrimarySiteForAccount) {
    const referenced = await isCustomerReferencedForSite(db, siteId, customer.id);
    if (!referenced) {
      return { applied: false, reason: 'stripe_app_mismatch' };
    }
  }

  const attr = await extractAttribution(db, siteId, customer.metadata, customer.email);
  const email = customer.email || null;
  const emailHash = email ? sha256Lower(email) : null;
  const createdAt = customer.created ? new Date(customer.created * 1000) : new Date();
  const growthMetadata = parseStripeGrowthIdentityMetadata(customer.metadata);
  const growthUserExternalId = growthMetadata.userExternalId;
  const growthAccountExternalId = growthMetadata.accountExternalId;

  // Stripe customer metadata is a trusted server-side identity handoff. It
  // may create the minimal user/account rows if the browser identify beacon
  // has not arrived yet. Browser collection never receives this privilege.
  if (growthUserExternalId || growthAccountExternalId) {
    await upsertProductIdentity(
      db,
      siteId,
      {
        user: growthUserExternalId ? { id: growthUserExternalId, email } : undefined,
        account: growthAccountExternalId
          ? {
              id: growthAccountExternalId,
              name: growthMetadata.accountName,
              plan: growthMetadata.accountPlan,
            }
          : undefined,
        visitor_id: attr.visitorId || undefined,
        session_id: attr.last.sessionId || undefined,
      },
      { trusted: true, allowStripeLink: false },
    );
  }

  const growthIdentity = await resolveEventIdentity(db, siteId, {
    visitorId: attr.visitorId || '',
    userExternalId: growthUserExternalId || undefined,
    accountExternalId: growthAccountExternalId || undefined,
  });

  // COALESCE on first_* keeps the original acquisition touch; last_*
  // fields always reflect the most recent attribution we have. createdAt
  // on INSERT is the customer's Stripe creation time (authoritative).
  await db
    .insert(stripeCustomers)
    .values({
      siteId,
      ownershipId: options?.ownershipId ?? null,
      stripeCustomerId: customer.id,
      email,
      emailHash,
      productUserId: growthIdentity.productUserId,
      productAccountId: growthIdentity.productAccountId,
      firstVisitorId: attr.visitorId,
      firstSessionId: attr.first.sessionId,
      firstUtmSource: attr.first.utmSource,
      firstUtmMedium: attr.first.utmMedium,
      firstUtmCampaign: attr.first.utmCampaign,
      firstReferrerDomain: attr.first.referrerDomain,
      firstLandingPath: attr.first.landingPath,
      lastUtmSource: attr.last.utmSource,
      lastUtmMedium: attr.last.utmMedium,
      lastUtmCampaign: attr.last.utmCampaign,
      lastReferrerDomain: attr.last.referrerDomain,
      lastLandingPath: attr.last.landingPath,
      createdAt,
      lastStripeEventId: eventId,
    })
    .onConflictDoUpdate({
      target: [stripeCustomers.siteId, stripeCustomers.stripeCustomerId],
      set: {
        ownershipId: sql`COALESCE(excluded.ownership_id, ${stripeCustomers.ownershipId})`,
        email: sql`excluded.email`,
        emailHash: sql`excluded.email_hash`,
        productUserId: sql`COALESCE(excluded.product_user_id, ${stripeCustomers.productUserId})`,
        productAccountId: sql`COALESCE(excluded.product_account_id, ${stripeCustomers.productAccountId})`,
        // first_* — preserve existing value (COALESCE keeps existing if non-null)
        firstVisitorId: sql`COALESCE(${stripeCustomers.firstVisitorId}, excluded.first_visitor_id)`,
        firstSessionId: sql`COALESCE(${stripeCustomers.firstSessionId}, excluded.first_session_id)`,
        firstUtmSource: sql`COALESCE(${stripeCustomers.firstUtmSource}, excluded.first_utm_source)`,
        firstUtmMedium: sql`COALESCE(${stripeCustomers.firstUtmMedium}, excluded.first_utm_medium)`,
        firstUtmCampaign: sql`COALESCE(${stripeCustomers.firstUtmCampaign}, excluded.first_utm_campaign)`,
        firstReferrerDomain: sql`COALESCE(${stripeCustomers.firstReferrerDomain}, excluded.first_referrer_domain)`,
        firstLandingPath: sql`COALESCE(${stripeCustomers.firstLandingPath}, excluded.first_landing_path)`,
        // last_* — new non-null value wins
        lastUtmSource: sql`COALESCE(excluded.last_utm_source, ${stripeCustomers.lastUtmSource})`,
        lastUtmMedium: sql`COALESCE(excluded.last_utm_medium, ${stripeCustomers.lastUtmMedium})`,
        lastUtmCampaign: sql`COALESCE(excluded.last_utm_campaign, ${stripeCustomers.lastUtmCampaign})`,
        lastReferrerDomain: sql`COALESCE(excluded.last_referrer_domain, ${stripeCustomers.lastReferrerDomain})`,
        lastLandingPath: sql`COALESCE(excluded.last_landing_path, ${stripeCustomers.lastLandingPath})`,
        updatedAt: sql`now()`,
        lastStripeEventId: sql`excluded.last_stripe_event_id`,
      },
    });
  return { applied: true };
}

export async function upsertSubscription(
  db: DBOrTx,
  siteId: number,
  sub: Stripe.Subscription,
  eventId: string | null,
  options?: StripeRouterOptions,
): Promise<StripeUpsertResult> {
  const ctx = await ensureSiteStripeContext(db, siteId, options?.siteStripeContext);
  if (!ctx) return { applied: false, reason: 'site_not_found' };

  const appTag = extractStripeObjectAppTag(sub);
  if (
    !stripeObjectMatchesSite({
      siteDomain: ctx.siteDomain,
      appAliases: ctx.appAliases,
      isPrimarySiteForAccount: ctx.isPrimarySiteForAccount,
      objectAppTag: appTag,
    })
  ) {
    return { applied: false, reason: 'stripe_app_mismatch' };
  }

  const item = sub.items?.data?.[0];
  const price = item?.price;
  const planAmount = price?.unit_amount ?? 0;
  const interval = (price?.recurring?.interval || 'month') as PlanInterval;
  const intervalCount = price?.recurring?.interval_count || 1;
  const mrr = mrrCentsFromPlan(planAmount, interval, intervalCount);

  const customerId = typeof sub.customer === 'string' ? sub.customer : sub.customer?.id || null;

  // Stripe moved period fields from subscription to subscription item in
  // the 2024-06-20 API version. Read from the primary item.
  const periodStart = item?.current_period_start
    ? new Date(item.current_period_start * 1000)
    : null;
  const periodEnd = item?.current_period_end ? new Date(item.current_period_end * 1000) : null;

  await db
    .insert(stripeSubscriptions)
    .values({
      siteId,
      ownershipId: options?.ownershipId ?? null,
      stripeSubscriptionId: sub.id,
      stripeCustomerId: customerId,
      status: sub.status as SubscriptionStatus,
      planAmountCents: planAmount,
      planInterval: interval,
      planIntervalCount: intervalCount,
      mrrCents: mrr,
      currentPeriodStart: periodStart,
      currentPeriodEnd: periodEnd,
      startedAt: toDate(sub.start_date),
      canceledAt: toDate(sub.canceled_at),
      trialEnd: toDate(sub.trial_end),
      cancelAtPeriodEnd: sub.cancel_at_period_end,
      createdAt: toDate(sub.start_date) ?? new Date(),
      lastStripeEventId: eventId,
    })
    .onConflictDoUpdate({
      target: [stripeSubscriptions.siteId, stripeSubscriptions.stripeSubscriptionId],
      set: {
        ownershipId: sql`COALESCE(excluded.ownership_id, ${stripeSubscriptions.ownershipId})`,
        stripeCustomerId: sql`excluded.stripe_customer_id`,
        status: sql`excluded.status`,
        planAmountCents: sql`excluded.plan_amount_cents`,
        planInterval: sql`excluded.plan_interval`,
        planIntervalCount: sql`excluded.plan_interval_count`,
        mrrCents: sql`excluded.mrr_cents`,
        currentPeriodStart: sql`excluded.current_period_start`,
        currentPeriodEnd: sql`excluded.current_period_end`,
        canceledAt: sql`excluded.canceled_at`,
        trialEnd: sql`excluded.trial_end`,
        cancelAtPeriodEnd: sql`excluded.cancel_at_period_end`,
        updatedAt: sql`now()`,
        lastStripeEventId: sql`excluded.last_stripe_event_id`,
      },
    });
  return { applied: true };
}

export async function detachSubscriptionRow(
  db: DBOrTx,
  siteId: number,
  stripeSubscriptionId: string,
  options?: { onlyIfNotDetached?: boolean },
): Promise<void> {
  const conditions = [
    eq(stripeSubscriptions.siteId, siteId),
    eq(stripeSubscriptions.stripeSubscriptionId, stripeSubscriptionId),
  ];
  if (options?.onlyIfNotDetached) {
    conditions.push(sql`${stripeSubscriptions.status} IS DISTINCT FROM 'detached'`);
  }
  await db
    .update(stripeSubscriptions)
    .set({ status: 'detached', updatedAt: sql`now()` })
    .where(and(...conditions));
}

export async function syncSubscriptionOrDetach(
  db: DBOrTx,
  siteId: number,
  sub: Stripe.Subscription,
  eventId: string | null,
  options?: StripeRouterOptions & { onlyIfNotDetached?: boolean },
): Promise<StripeUpsertResult> {
  const res = await upsertSubscription(db, siteId, sub, eventId, options);
  if (!res.applied && res.reason === 'stripe_app_mismatch') {
    await detachSubscriptionRow(db, siteId, sub.id, {
      onlyIfNotDetached: options?.onlyIfNotDetached,
    });
  }
  return res;
}

// Extract every PaymentIntent linked to an invoice via the InvoicePayment
// sub-resource (Stripe 2024-09+ API: this is the only surviving invoice↔PI
// link after `invoice.charge` / `invoice.payment_intent` were removed).
function extractInvoicePaymentIntentIds(invoice: any): string[] {
  const data = invoice?.payments?.data;
  if (!Array.isArray(data)) return [];
  const out: string[] = [];
  for (const p of data) {
    const pi = p?.payment?.payment_intent;
    if (typeof pi === 'string' && pi) out.push(pi);
    else if (pi && typeof pi === 'object' && pi.id) out.push(pi.id);
  }
  return out;
}

function hasUnexpandedInvoicePaymentIntent(invoice: any): string[] {
  const data = invoice?.payments?.data;
  if (!Array.isArray(data)) return [];
  const out: string[] = [];
  for (const p of data) {
    const pi = p?.payment?.payment_intent ?? p?.payment_intent;
    if (typeof pi === 'string' && pi) out.push(pi);
  }
  return out;
}

/**
 * Pre-resolve PaymentIntent `metadata.app` tags for untagged invoices outside an
 * open Postgres transaction so batch backfill/reconcile avoids holding DB locks
 * across Stripe API round-trips.
 */
export async function warmInvoicePaymentIntentTags(
  invoices: readonly Stripe.Invoice[],
  stripeClient: Stripe,
  runTracking: StripeAppRunTracking,
): Promise<void> {
  if (!runTracking.piAppTagCache) runTracking.piAppTagCache = new Map();
  const piIdsToFetch: string[] = [];
  const seen = new Set<string>();
  for (const inv of invoices) {
    if (extractStripeObjectAppTag(inv) !== null) continue;
    const unexpanded = hasUnexpandedInvoicePaymentIntent(inv);
    for (const piId of unexpanded) {
      if (!runTracking.piAppTagCache.has(piId) && !seen.has(piId)) {
        seen.add(piId);
        piIdsToFetch.push(piId);
      }
    }
  }
  const CONCURRENCY = 10;
  for (let i = 0; i < piIdsToFetch.length; i += CONCURRENCY) {
    const batch = piIdsToFetch.slice(i, i + CONCURRENCY);
    await Promise.all(batch.map((piId) => resolvePiFromStripe(piId, stripeClient, runTracking)));
  }
}

export async function upsertInvoice(
  db: DBOrTx,
  siteId: number,
  invoice: Stripe.Invoice,
  eventId: string | null,
  stripeClient?: Stripe,
  options?: StripeRouterOptions,
): Promise<StripeUpsertResult> {
  const ctx = await ensureSiteStripeContext(db, siteId, options?.siteStripeContext);
  if (!ctx) return { applied: false, reason: 'site_not_found' };

  const customerId =
    typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id || null;
  let invAny = invoice as any;
  const subRef = invAny.parent?.subscription_details?.subscription ?? invAny.subscription ?? null;
  const subscriptionId = subRef ? (typeof subRef === 'string' ? subRef : subRef.id) : null;

  let piIds = extractInvoicePaymentIntentIds(invAny);
  let appTag = extractStripeObjectAppTag(invAny);
  const recordRejectedInvoice = () => {
    if (invoice.id) options?.runTracking?.rejectedInvoiceIds?.add(invoice.id);
    for (const piId of piIds) {
      options?.runTracking?.rejectedPaymentIntentIds?.add(piId);
    }
  };

  if (
    appTag !== null &&
    !stripeObjectMatchesSite({
      siteDomain: ctx.siteDomain,
      appAliases: ctx.appAliases,
      isPrimarySiteForAccount: ctx.isPrimarySiteForAccount,
      objectAppTag: appTag,
    })
  ) {
    recordRejectedInvoice();
    return { applied: false, reason: 'stripe_app_mismatch' };
  }

  // Webhook payloads don't expand `payments` by default — re-fetch when a
  // client is provided. Reconcile/backfill already expand at list time.
  const hasExpandedPayments = Array.isArray(invAny?.payments?.data);
  if (!hasExpandedPayments && piIds.length === 0 && stripeClient && invoice.id) {
    try {
      const fresh = await stripeClient.invoices.retrieve(invoice.id, {
        expand: ['payments'],
      } as any);
      invAny = fresh as any;
      piIds = extractInvoicePaymentIntentIds(invAny);
      if (appTag === null) appTag = extractStripeObjectAppTag(invAny);
    } catch {
      // Non-fatal — reconcile or a later invoice.paid retry will fill it.
    }
  }

  if (appTag === null && (!ctx.isPrimarySiteForAccount || ctx.sharedSiteIds.length > 1)) {
    const unexpandedPiIds = hasUnexpandedInvoicePaymentIntent(invAny);
    const candidatePiIds = unexpandedPiIds.length > 0 ? unexpandedPiIds : piIds;
    const allowLivePiFetch = Boolean(
      stripeClient &&
      (!ctx.isPrimarySiteForAccount || (ctx.sharedSiteIds.length > 1 && options?.fetchPiOnPrimary)),
    );
    for (const piId of candidatePiIds) {
      const { appTag: piTag } = await resolvePiFromStripe(
        piId,
        allowLivePiFetch ? stripeClient : undefined,
        options?.runTracking,
      );
      if (piTag !== null) {
        appTag = piTag;
        break;
      }
    }
    if (appTag === null && subscriptionId && allowLivePiFetch) {
      appTag = await resolveSubscriptionTagFromInvoice(invAny, stripeClient);
    }
  }

  if (
    !stripeObjectMatchesSite({
      siteDomain: ctx.siteDomain,
      appAliases: ctx.appAliases,
      isPrimarySiteForAccount: ctx.isPrimarySiteForAccount,
      objectAppTag: appTag,
    })
  ) {
    recordRejectedInvoice();
    return { applied: false, reason: 'stripe_app_mismatch' };
  }

  const primaryPi = (() => {
    const data = invAny?.payments?.data;
    if (Array.isArray(data)) {
      const succeeded = data
        .filter((p: any) => p?.status === 'paid' && typeof p?.payment?.payment_intent === 'string')
        .sort((a: any, b: any) => (b?.created || 0) - (a?.created || 0))[0];
      if (succeeded?.payment?.payment_intent) return succeeded.payment.payment_intent as string;
    }
    return piIds[0] || null;
  })();

  const paidAt =
    invoice.status === 'paid' && invoice.status_transitions?.paid_at
      ? new Date(invoice.status_transitions.paid_at * 1000)
      : null;

  await db
    .insert(stripeInvoices)
    .values({
      siteId,
      ownershipId: options?.ownershipId ?? null,
      stripeInvoiceId: invoice.id,
      stripeCustomerId: customerId,
      stripeSubscriptionId: subscriptionId,
      stripePaymentIntentId: primaryPi,
      amountPaidCents: invoice.amount_paid ?? 0,
      amountDueCents: invoice.amount_due ?? 0,
      status: invoice.status as InvoiceStatus,
      billingReason: invoice.billing_reason as InvoiceBillingReason,
      periodStart: toDate(invoice.period_start),
      periodEnd: toDate(invoice.period_end),
      paidAt,
      createdAt: toDate(invoice.created) ?? new Date(),
      lastStripeEventId: eventId,
    })
    .onConflictDoUpdate({
      target: [stripeInvoices.siteId, stripeInvoices.stripeInvoiceId],
      set: {
        ownershipId: sql`COALESCE(excluded.ownership_id, ${stripeInvoices.ownershipId})`,
        stripeCustomerId: sql`excluded.stripe_customer_id`,
        stripeSubscriptionId: sql`excluded.stripe_subscription_id`,
        stripePaymentIntentId: sql`COALESCE(excluded.stripe_payment_intent_id, ${stripeInvoices.stripePaymentIntentId})`,
        amountPaidCents: sql`excluded.amount_paid_cents`,
        amountDueCents: sql`excluded.amount_due_cents`,
        status: sql`excluded.status`,
        billingReason: sql`excluded.billing_reason`,
        periodStart: sql`excluded.period_start`,
        periodEnd: sql`excluded.period_end`,
        paidAt: sql`excluded.paid_at`,
        updatedAt: sql`now()`,
        lastStripeEventId: sql`excluded.last_stripe_event_id`,
      },
    });

  // Self-heal: a charge upserted before the invoice arrives has a null
  // stripe_invoice_id. Now that the invoice is known, link orphaned charges
  // by PI and reclassify so subscription_* types replace the tentative
  // one_time / unclassified they were stored as.
  for (const pi of piIds) {
    await db
      .update(stripeCharges)
      .set({ stripeInvoiceId: invoice.id })
      .where(
        and(
          eq(stripeCharges.siteId, siteId),
          eq(stripeCharges.stripePaymentIntentId, pi),
          isNull(stripeCharges.stripeInvoiceId),
        ),
      );
  }

  const charges = await db
    .select({ id: stripeCharges.stripeChargeId })
    .from(stripeCharges)
    .where(and(eq(stripeCharges.siteId, siteId), eq(stripeCharges.stripeInvoiceId, invoice.id)));

  for (const row of charges) {
    const product = classifyCharge({ invoice: invAny as Stripe.Invoice });
    await db
      .update(stripeCharges)
      .set({ productType: product, updatedAt: sql`now()` })
      .where(and(eq(stripeCharges.siteId, siteId), eq(stripeCharges.stripeChargeId, row.id)));
  }
  return { applied: true };
}

interface ChargeSiteEvaluation {
  matched: boolean;
  invoiceId: string | null;
  piId: string | null;
  storedInvoice: { billing_reason: string | null; stripe_subscription_id: string | null } | null;
  fetchedPi: Stripe.PaymentIntent | null;
  fetchedInvoice: Stripe.Invoice | null;
}

function extractChargeIds(charge: Stripe.Charge): {
  invoiceId: string | null;
  piId: string | null;
} {
  const chargeAny = charge as any;
  const invoiceRef = chargeAny.invoice ?? null;
  const invoiceId: string | null = invoiceRef
    ? typeof invoiceRef === 'string'
      ? invoiceRef
      : (invoiceRef.id ?? null)
    : null;
  const piId = charge.payment_intent
    ? typeof charge.payment_intent === 'string'
      ? charge.payment_intent
      : charge.payment_intent.id
    : null;
  return { invoiceId, piId };
}

/**
 * Pre-resolve invoice `metadata.app` tags for ambiguous untagged charges
 * outside an open DB transaction so chunked backfill and reconcile do not rely
 * solely on in-run rejected ID sets across chunk boundaries.
 */
export async function warmChargeInvoiceTags(
  charges: readonly Stripe.Charge[],
  db: DBOrTx,
  siteStripeContext: SiteStripeContext,
  stripeClient: Stripe,
  runTracking: StripeAppRunTracking,
): Promise<void> {
  if (siteStripeContext.isPrimarySiteForAccount && siteStripeContext.sharedSiteIds.length <= 1) {
    return;
  }
  if (!runTracking.chargeInvoiceAppTagCache) runTracking.chargeInvoiceAppTagCache = new Map();

  const candidates: Array<{
    charge: Stripe.Charge;
    invoiceId: string | null;
    piId: string | null;
  }> = [];
  const candidateInvoiceIds = new Set<string>();
  const candidatePiIds = new Set<string>();

  for (const charge of charges) {
    if (extractStripeObjectAppTag(charge) !== null) continue;
    if (runTracking.chargeInvoiceAppTagCache.has(charge.id)) continue;
    const { invoiceId, piId } = extractChargeIds(charge);
    if (!invoiceId && !piId) continue;
    if (piId && runTracking.rejectedPaymentIntentIds?.has(piId)) continue;
    if (invoiceId && runTracking.rejectedInvoiceIds?.has(invoiceId)) continue;
    candidates.push({ charge, invoiceId, piId });
    if (invoiceId) candidateInvoiceIds.add(invoiceId);
    if (piId) candidatePiIds.add(piId);
  }

  if (candidates.length === 0) return;

  const knownInvoiceIds = new Set<string>();
  const knownPiIds = new Set<string>();
  const idFilters: SQL[] = [];
  if (candidateInvoiceIds.size > 0) {
    idFilters.push(inArray(stripeInvoices.stripeInvoiceId, [...candidateInvoiceIds]));
  }
  if (candidatePiIds.size > 0) {
    idFilters.push(inArray(stripeInvoices.stripePaymentIntentId, [...candidatePiIds]));
  }
  if (idFilters.length > 0) {
    const existingInvoices = await db
      .select({
        stripeInvoiceId: stripeInvoices.stripeInvoiceId,
        stripePaymentIntentId: stripeInvoices.stripePaymentIntentId,
      })
      .from(stripeInvoices)
      .where(
        and(inArray(stripeInvoices.siteId, siteStripeContext.sharedSiteIds), or(...idFilters)),
      );
    for (const row of existingInvoices) {
      if (row.stripeInvoiceId) knownInvoiceIds.add(row.stripeInvoiceId);
      if (row.stripePaymentIntentId) knownPiIds.add(row.stripePaymentIntentId);
    }
  }

  const toFetch = candidates.filter(
    ({ invoiceId, piId }) =>
      !(invoiceId && knownInvoiceIds.has(invoiceId)) && !(piId && knownPiIds.has(piId)),
  );

  const CONCURRENCY = 10;
  for (let i = 0; i < toFetch.length; i += CONCURRENCY) {
    const batch = toFetch.slice(i, i + CONCURRENCY);
    await Promise.all(
      batch.map(async ({ charge, invoiceId, piId }) => {
        const res = await resolveInvoiceFromStripe(invoiceId, piId, stripeClient);
        const resolvedInvoiceId = invoiceId ?? res.invoice?.id ?? null;
        runTracking.chargeInvoiceAppTagCache!.set(charge.id, {
          invoiceId: resolvedInvoiceId,
          appTag: res.appTag,
          invoice: res.invoice,
        });
        if (
          res.appTag !== null &&
          !stripeObjectMatchesSite({
            siteDomain: siteStripeContext.siteDomain,
            appAliases: siteStripeContext.appAliases,
            isPrimarySiteForAccount: siteStripeContext.isPrimarySiteForAccount,
            objectAppTag: res.appTag,
          })
        ) {
          runTracking.rejectedChargeIds?.add(charge.id);
          if (piId) runTracking.rejectedPaymentIntentIds?.add(piId);
          if (resolvedInvoiceId) runTracking.rejectedInvoiceIds?.add(resolvedInvoiceId);
        }
      }),
    );
  }
}

/**
 * Pre-resolve charge app tags for untagged refunds/disputes on a shared
 * primary site outside an open DB transaction so chunked backfill does not
 * ingest sibling refunds/disputes before the sibling site backfills.
 */
export async function warmChargeLinkedTags(
  items: readonly { metadata?: unknown; charge?: unknown; payment_intent?: unknown }[],
  db: DBOrTx,
  siteStripeContext: SiteStripeContext,
  stripeClient: Stripe,
  runTracking: StripeAppRunTracking,
): Promise<void> {
  if (!siteStripeContext.isPrimarySiteForAccount || siteStripeContext.sharedSiteIds.length <= 1) {
    return;
  }
  if (!runTracking.chargeAppTagCache) runTracking.chargeAppTagCache = new Map();

  const candidateChargeIds: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (extractStripeObjectAppTag(item) !== null) continue;
    const chargeId =
      typeof item.charge === 'string'
        ? item.charge
        : item.charge && typeof item.charge === 'object' && 'id' in item.charge
          ? String((item.charge as { id: unknown }).id ?? '')
          : '';
    if (!chargeId) continue;
    if (runTracking.rejectedChargeIds?.has(chargeId)) continue;
    if (runTracking.chargeAppTagCache.has(chargeId)) continue;
    if (!seen.has(chargeId)) {
      seen.add(chargeId);
      candidateChargeIds.push(chargeId);
    }
  }

  if (candidateChargeIds.length === 0) return;

  const knownChargeIds = new Set<string>();
  const existingCharges = await db
    .select({ stripeChargeId: stripeCharges.stripeChargeId })
    .from(stripeCharges)
    .where(
      and(
        inArray(stripeCharges.siteId, siteStripeContext.sharedSiteIds),
        inArray(stripeCharges.stripeChargeId, candidateChargeIds),
      ),
    );
  for (const row of existingCharges) {
    knownChargeIds.add(row.stripeChargeId);
  }

  const toFetch = candidateChargeIds.filter((id) => !knownChargeIds.has(id));
  const CONCURRENCY = 10;
  for (let i = 0; i < toFetch.length; i += CONCURRENCY) {
    const batch = toFetch.slice(i, i + CONCURRENCY);
    await Promise.all(
      batch.map(async (chargeId) => {
        const tag = await resolveChargeAppTagFromStripe(chargeId, stripeClient);
        runTracking.chargeAppTagCache!.set(chargeId, tag);
        if (
          tag !== null &&
          !stripeObjectMatchesSite({
            siteDomain: siteStripeContext.siteDomain,
            appAliases: siteStripeContext.appAliases,
            isPrimarySiteForAccount: siteStripeContext.isPrimarySiteForAccount,
            objectAppTag: tag,
          })
        ) {
          runTracking.rejectedChargeIds?.add(chargeId);
        }
      }),
    );
  }
}

async function evaluateChargeForSite(
  db: DBOrTx,
  siteId: number,
  charge: Stripe.Charge,
  ctx: SiteStripeContext,
  options?: StripeRouterOptions & { allowExistingChargeRow?: boolean },
): Promise<ChargeSiteEvaluation> {
  const { invoiceId: initialInvoiceId, piId } = extractChargeIds(charge);
  let invoiceId = initialInvoiceId;

  const recordRejected = () => {
    options?.runTracking?.rejectedChargeIds?.add(charge.id);
    if (piId) options?.runTracking?.rejectedPaymentIntentIds?.add(piId);
  };

  let appTag = extractStripeObjectAppTag(charge);
  let fetchedPi: Stripe.PaymentIntent | null = null;
  let fetchedInvoice: Stripe.Invoice | null = null;

  if (appTag !== null) {
    if (
      !stripeObjectMatchesSite({
        siteDomain: ctx.siteDomain,
        appAliases: ctx.appAliases,
        isPrimarySiteForAccount: ctx.isPrimarySiteForAccount,
        objectAppTag: appTag,
      })
    ) {
      recordRejected();
      return {
        matched: false,
        invoiceId,
        piId,
        storedInvoice: null,
        fetchedPi: null,
        fetchedInvoice: null,
      };
    }
  } else if (
    piId &&
    typeof charge.payment_intent !== 'object' &&
    options?.stripeClient &&
    (!ctx.isPrimarySiteForAccount || (ctx.sharedSiteIds.length > 1 && options.fetchPiOnPrimary))
  ) {
    const piRes = await resolvePiFromStripe(piId, options.stripeClient, options.runTracking);
    fetchedPi = piRes.paymentIntent;
    if (piRes.appTag !== null) {
      appTag = piRes.appTag;
      if (
        !stripeObjectMatchesSite({
          siteDomain: ctx.siteDomain,
          appAliases: ctx.appAliases,
          isPrimarySiteForAccount: ctx.isPrimarySiteForAccount,
          objectAppTag: appTag,
        })
      ) {
        recordRejected();
        return {
          matched: false,
          invoiceId,
          piId,
          storedInvoice: null,
          fetchedPi,
          fetchedInvoice: null,
        };
      }
    }
  }

  // Stripe 2024-09+ API removed `charge.invoice`; the only surviving link
  // is `stripe_invoices.stripe_payment_intent_id`. Look up invoice by PI.
  if (!invoiceId && piId) {
    const [row] = await db
      .select({ stripeInvoiceId: stripeInvoices.stripeInvoiceId })
      .from(stripeInvoices)
      .where(
        and(eq(stripeInvoices.siteId, siteId), eq(stripeInvoices.stripePaymentIntentId, piId)),
      );
    if (row?.stripeInvoiceId) invoiceId = row.stripeInvoiceId;
  }

  // Use snake_case aliases to match the shape classifyCharge expects
  const [storedInvoice] = invoiceId
    ? await db
        .select({
          billing_reason: stripeInvoices.billingReason,
          stripe_subscription_id: stripeInvoices.stripeSubscriptionId,
        })
        .from(stripeInvoices)
        .where(
          and(eq(stripeInvoices.siteId, siteId), eq(stripeInvoices.stripeInvoiceId, invoiceId)),
        )
    : [null];

  if (appTag !== null) {
    return {
      matched: true,
      invoiceId,
      piId,
      storedInvoice: storedInvoice ?? null,
      fetchedPi,
      fetchedInvoice: null,
    };
  }

  const cachedInvoice = options?.runTracking?.chargeInvoiceAppTagCache?.get(charge.id);
  if (cachedInvoice && cachedInvoice.appTag !== null) {
    if (
      !stripeObjectMatchesSite({
        siteDomain: ctx.siteDomain,
        appAliases: ctx.appAliases,
        isPrimarySiteForAccount: ctx.isPrimarySiteForAccount,
        objectAppTag: cachedInvoice.appTag,
      })
    ) {
      recordRejected();
      return {
        matched: false,
        invoiceId,
        piId,
        storedInvoice: null,
        fetchedPi,
        fetchedInvoice: null,
      };
    }
    return {
      matched: true,
      invoiceId: invoiceId ?? cachedInvoice.invoiceId ?? cachedInvoice.invoice?.id ?? null,
      piId,
      storedInvoice: storedInvoice ?? null,
      fetchedPi,
      fetchedInvoice: cachedInvoice.invoice ?? null,
    };
  }

  if (storedInvoice) {
    return {
      matched: true,
      invoiceId,
      piId,
      storedInvoice,
      fetchedPi,
      fetchedInvoice: null,
    };
  }

  if (options?.allowExistingChargeRow && (await isChargePresentForSite(db, siteId, charge.id))) {
    return {
      matched: true,
      invoiceId,
      piId,
      storedInvoice: null,
      fetchedPi,
      fetchedInvoice: null,
    };
  }

  if (ctx.isPrimarySiteForAccount) {
    const siblingSiteIds = ctx.sharedSiteIds.filter((id) => id !== siteId);
    const rejectedByRun =
      Boolean(options?.runTracking?.rejectedChargeIds?.has(charge.id)) ||
      (piId != null && Boolean(options?.runTracking?.rejectedPaymentIntentIds?.has(piId))) ||
      (invoiceId != null && Boolean(options?.runTracking?.rejectedInvoiceIds?.has(invoiceId)));
    const ownedBySibling =
      !rejectedByRun &&
      siblingSiteIds.length > 0 &&
      (await isInvoiceOwnedBySiblingSite(db, siblingSiteIds, invoiceId, piId));

    let rejectedByRemoteInvoice = false;
    if (
      !rejectedByRun &&
      !ownedBySibling &&
      !cachedInvoice &&
      options?.stripeClient &&
      ctx.sharedSiteIds.length > 1 &&
      options.fetchPiOnPrimary
    ) {
      const invRes = await resolveInvoiceFromStripe(invoiceId, piId, options.stripeClient);
      if (
        invRes.appTag !== null &&
        !stripeObjectMatchesSite({
          siteDomain: ctx.siteDomain,
          appAliases: ctx.appAliases,
          isPrimarySiteForAccount: ctx.isPrimarySiteForAccount,
          objectAppTag: invRes.appTag,
        })
      ) {
        rejectedByRemoteInvoice = true;
      }
    }

    if (rejectedByRun || ownedBySibling || rejectedByRemoteInvoice) {
      recordRejected();
      return {
        matched: false,
        invoiceId,
        piId,
        storedInvoice: null,
        fetchedPi,
        fetchedInvoice: null,
      };
    }

    return {
      matched: true,
      invoiceId,
      piId,
      storedInvoice: null,
      fetchedPi,
      fetchedInvoice: null,
    };
  }

  if (options?.stripeClient && !cachedInvoice) {
    const invRes = await resolveInvoiceFromStripe(invoiceId, piId, options.stripeClient);
    if (
      invRes.appTag !== null &&
      stripeObjectMatchesSite({
        siteDomain: ctx.siteDomain,
        appAliases: ctx.appAliases,
        isPrimarySiteForAccount: ctx.isPrimarySiteForAccount,
        objectAppTag: invRes.appTag,
      })
    ) {
      fetchedInvoice = invRes.invoice;
      return {
        matched: true,
        invoiceId: invoiceId ?? fetchedInvoice?.id ?? null,
        piId,
        storedInvoice: null,
        fetchedPi,
        fetchedInvoice,
      };
    }
  }

  recordRejected();
  return {
    matched: false,
    invoiceId,
    piId,
    storedInvoice: null,
    fetchedPi,
    fetchedInvoice: null,
  };
}

export async function upsertCharge(
  db: DBOrTx,
  siteId: number,
  charge: Stripe.Charge,
  eventId: string | null,
  options?: StripeRouterOptions,
): Promise<{
  productType: string | null;
  applied: boolean;
  reason?: 'stripe_app_mismatch' | 'site_not_found';
}> {
  const ctx = await ensureSiteStripeContext(db, siteId, options?.siteStripeContext);
  if (!ctx) return { productType: null, applied: false, reason: 'site_not_found' };

  const evalResult = await evaluateChargeForSite(db, siteId, charge, ctx, options);
  if (!evalResult.matched) {
    return { productType: null, applied: false, reason: 'stripe_app_mismatch' };
  }

  const chargeAny = charge as any;
  const invoiceRef = chargeAny.invoice ?? null;
  const invoiceId = evalResult.invoiceId;
  const piId = evalResult.piId;
  const customerId = charge.customer
    ? typeof charge.customer === 'string'
      ? charge.customer
      : charge.customer.id
    : null;

  const productType = classifyCharge({
    invoice: typeof invoiceRef === 'object' ? invoiceRef : evalResult.fetchedInvoice,
    storedInvoice: evalResult.storedInvoice ?? null,
    paymentIntent:
      typeof charge.payment_intent === 'object' ? charge.payment_intent : evalResult.fetchedPi,
  });

  // A product (payments/ingest) or the old backfill may already hold this payment
  // under its payment-intent id. Adopt that row so one payment is one row.
  // Stripe's captured amount wins, and refunds recorded against the payment-intent
  // id move with the charge so refund joins keep working.
  if (piId && charge.id !== piId && charge.status === 'succeeded') {
    const adopted = await db.execute(sql`
      UPDATE stripe_charges
      SET stripe_charge_id = ${charge.id},
          stripe_payment_intent_id = ${piId},
          amount_cents = ${charge.amount_captured || charge.amount || 0}
      WHERE site_id = ${siteId} AND stripe_charge_id = ${piId}
        AND NOT EXISTS (
          SELECT 1 FROM stripe_charges WHERE site_id = ${siteId} AND stripe_charge_id = ${charge.id}
        )
      RETURNING id`);
    if ((adopted as unknown as unknown[]).length > 0) {
      await db.execute(sql`
        UPDATE stripe_refunds SET stripe_charge_id = ${charge.id}
        WHERE site_id = ${siteId} AND stripe_charge_id = ${piId}`);
    }
  }

  await db
    .insert(stripeCharges)
    .values({
      siteId,
      ownershipId: options?.ownershipId ?? null,
      stripeChargeId: charge.id,
      stripePaymentIntentId: piId,
      stripeInvoiceId: invoiceId,
      stripeCustomerId: customerId,
      amountCents: charge.amount_captured || charge.amount || 0,
      currency: charge.currency || 'usd',
      productType,
      status: charge.status || null,
      capturedAt: toDate(charge.created),
      createdAt: toDate(charge.created) ?? new Date(),
      lastStripeEventId: eventId,
    })
    .onConflictDoUpdate({
      target: [stripeCharges.siteId, stripeCharges.stripeChargeId],
      set: {
        ownershipId: sql`COALESCE(excluded.ownership_id, ${stripeCharges.ownershipId})`,
        stripeInvoiceId: sql`COALESCE(excluded.stripe_invoice_id, ${stripeCharges.stripeInvoiceId})`,
        stripePaymentIntentId: sql`COALESCE(excluded.stripe_payment_intent_id, ${stripeCharges.stripePaymentIntentId})`,
        stripeCustomerId: sql`COALESCE(excluded.stripe_customer_id, ${stripeCharges.stripeCustomerId})`,
        productType: sql`CASE WHEN ${stripeCharges.productType} IS NULL OR ${stripeCharges.productType} = 'unclassified' THEN excluded.product_type ELSE ${stripeCharges.productType} END`,
        status: sql`excluded.status`,
        updatedAt: sql`now()`,
        lastStripeEventId: sql`excluded.last_stripe_event_id`,
      },
    });
  return { productType, applied: true };
}

export async function upsertRefund(
  db: DBOrTx,
  siteId: number,
  refund: Stripe.Refund,
  eventId: string | null,
  options?: StripeRouterOptions & { parentChargeMatched?: boolean },
): Promise<StripeUpsertResult> {
  const ctx = await ensureSiteStripeContext(db, siteId, options?.siteStripeContext);
  if (!ctx) return { applied: false, reason: 'site_not_found' };

  const chargeId = refund.charge
    ? typeof refund.charge === 'string'
      ? refund.charge
      : refund.charge.id
    : null;

  const allowed = await evaluateChargeLinkedObjectForSite(
    db,
    siteId,
    refund,
    chargeId,
    ctx,
    options,
  );
  if (!allowed) {
    return { applied: false, reason: 'stripe_app_mismatch' };
  }

  await db
    .insert(stripeRefunds)
    .values({
      siteId,
      ownershipId: options?.ownershipId ?? null,
      stripeRefundId: refund.id,
      stripeChargeId: chargeId,
      amountCents: refund.amount || 0,
      kind: 'refund',
      status: refund.status ?? null,
      reason: refund.reason || null,
      createdAt: toDate(refund.created) ?? new Date(),
      lastStripeEventId: eventId,
    })
    // onConflictDoUpdate (not DoNothing) so a later refund.updated can refresh
    // status — e.g. pending → failed. A failed/canceled refund must stop
    // reducing net revenue, which the revenue query keys off `status`.
    .onConflictDoUpdate({
      target: [stripeRefunds.siteId, stripeRefunds.stripeRefundId],
      set: {
        ownershipId: sql`COALESCE(excluded.ownership_id, ${stripeRefunds.ownershipId})`,
        status: refund.status ?? null,
        amountCents: refund.amount || 0,
        lastStripeEventId: eventId,
      },
    });
  return { applied: true };
}

async function recordDisputeRow(
  db: DBOrTx,
  siteId: number,
  dispute: Stripe.Dispute,
  kind: 'dispute_withdrawn' | 'dispute_reversed',
  occurredAt: number,
  eventId: string | null,
  ownershipId?: number | null,
): Promise<void> {
  const chargeId = typeof dispute.charge === 'string' ? dispute.charge : dispute.charge?.id || null;
  // Compose a stable synthetic ID so replayed events don't double-insert.
  const syntheticId = `${dispute.id}:${kind}`;

  await db
    .insert(stripeRefunds)
    .values({
      siteId,
      ownershipId: ownershipId ?? null,
      stripeRefundId: syntheticId,
      stripeChargeId: chargeId,
      amountCents: dispute.amount || 0,
      kind,
      reason: dispute.reason || null,
      createdAt: new Date(occurredAt * 1000),
      lastStripeEventId: eventId,
    })
    .onConflictDoUpdate({
      target: [stripeRefunds.siteId, stripeRefunds.stripeRefundId],
      set: {
        ownershipId: sql`COALESCE(${stripeRefunds.ownershipId}, excluded.ownership_id)`,
      },
    });
}

async function handleDispute(
  db: DBOrTx,
  siteId: number,
  event: Stripe.Event,
  ctx: SiteStripeContext,
  stripeClient?: Stripe,
  options?: StripeRouterOptions,
): Promise<DispatchResult> {
  const dispute = event.data.object as Stripe.Dispute;
  const chargeId = typeof dispute.charge === 'string' ? dispute.charge : dispute.charge?.id || null;

  const allowed = await evaluateChargeLinkedObjectForSite(db, siteId, dispute, chargeId, ctx, {
    siteStripeContext: ctx,
    stripeClient,
    fetchPiOnPrimary: true,
    runTracking: options?.runTracking,
  });
  if (!allowed) {
    return { status: 'ignored', reason: 'stripe_app_mismatch' };
  }

  // S8d: forward the digested dispute as a domain event (tail-only addition —
  // no billing/verification/classification logic above is touched).
  const emitDispute = (kind: 'dispute_withdrawn' | 'dispute_reversed') =>
    emitSiteEvent(
      siteId,
      'payments.dispute.created',
      {
        stripeEventId: event.id,
        stripeEventType: event.type,
        kind,
        disputeId: dispute.id,
        chargeId,
        amountCents: dispute.amount || 0,
        currency: dispute.currency ?? null,
        reason: dispute.reason || null,
      },
      db,
    );

  if (event.type === 'charge.dispute.funds_withdrawn') {
    await recordDisputeRow(
      db,
      siteId,
      dispute,
      'dispute_withdrawn',
      event.created,
      event.id,
      options?.ownershipId,
    );
    await emitDispute('dispute_withdrawn');
    return { status: 'processed' };
  }
  if (event.type === 'charge.dispute.closed') {
    if (dispute.status === 'won') {
      await recordDisputeRow(
        db,
        siteId,
        dispute,
        'dispute_reversed',
        event.created,
        event.id,
        options?.ownershipId,
      );
      await emitDispute('dispute_reversed');
      return { status: 'processed' };
    }
    return { status: 'ignored', reason: `dispute closed with status=${dispute.status}` };
  }
  return { status: 'ignored', reason: `unhandled dispute event: ${event.type}` };
}

// Dispute reconciliation from a `disputes.list` snapshot — mirrors webhook
// semantics so backfill / hourly reconcile converge on the same state as
// live webhook ingestion.
export async function upsertDisputeFromSnapshot(
  db: DBOrTx,
  siteId: number,
  dispute: Stripe.Dispute,
  eventId: string | null,
  options?: StripeRouterOptions,
): Promise<StripeUpsertResult> {
  const ctx = await ensureSiteStripeContext(db, siteId, options?.siteStripeContext);
  if (!ctx) return { applied: false, reason: 'site_not_found' };

  const status = dispute.status as string;
  if (
    status === 'warning_needs_response' ||
    status === 'warning_under_review' ||
    status === 'warning_closed'
  ) {
    return { applied: false, reason: 'dispute_warning_ignored' };
  }

  const chargeId = typeof dispute.charge === 'string' ? dispute.charge : dispute.charge?.id || null;
  const allowed = await evaluateChargeLinkedObjectForSite(
    db,
    siteId,
    dispute,
    chargeId,
    ctx,
    options,
  );
  if (!allowed) {
    return { applied: false, reason: 'stripe_app_mismatch' };
  }

  const bts = (dispute.balance_transactions || []) as Array<{ created: number; net: number }>;
  const withdrawalTxn = bts.find((t) => t.net < 0);
  const reversalTxn = bts.find((t) => t.net > 0);

  const withdrawnAt = withdrawalTxn?.created ?? dispute.created;
  await recordDisputeRow(
    db,
    siteId,
    dispute,
    'dispute_withdrawn',
    withdrawnAt,
    eventId,
    options?.ownershipId,
  );

  if (status === 'won') {
    const reversedAt = reversalTxn?.created ?? dispute.created;
    await recordDisputeRow(
      db,
      siteId,
      dispute,
      'dispute_reversed',
      reversedAt,
      eventId,
      options?.ownershipId,
    );
  }
  return { applied: true };
}

async function handlePaymentIntent(
  db: DBOrTx,
  siteId: number,
  pi: Stripe.PaymentIntent,
  eventId: string | null,
  ctx: SiteStripeContext,
  options?: StripeRouterOptions,
): Promise<DispatchResult> {
  const appTag = extractStripeObjectAppTag(pi);
  if (
    !stripeObjectMatchesSite({
      siteDomain: ctx.siteDomain,
      appAliases: ctx.appAliases,
      isPrimarySiteForAccount: ctx.isPrimarySiteForAccount,
      objectAppTag: appTag,
    })
  ) {
    return { status: 'ignored', reason: 'stripe_app_mismatch' };
  }

  if (!pi.latest_charge) return { status: 'ignored', reason: 'no latest_charge on PI' };
  const chargeId = typeof pi.latest_charge === 'string' ? pi.latest_charge : pi.latest_charge.id;

  const [existing] = await db
    .select({
      stripeInvoiceId: stripeCharges.stripeInvoiceId,
      productType: stripeCharges.productType,
    })
    .from(stripeCharges)
    .where(and(eq(stripeCharges.siteId, siteId), eq(stripeCharges.stripeChargeId, chargeId)));

  if (!existing) return { status: 'ignored', reason: 'charge not yet recorded' };
  // Invoice-based classification wins — PI metadata doesn't override
  // subscription_new/renewal/proration.
  if (existing.stripeInvoiceId)
    return { status: 'ignored', reason: 'invoice-backed charge keeps invoice classification' };

  const productType = classifyCharge({ paymentIntent: pi });
  await db
    .update(stripeCharges)
    .set({
      productType,
      ...(options?.ownershipId != null
        ? { ownershipId: sql`COALESCE(${stripeCharges.ownershipId}, ${options.ownershipId})` }
        : {}),
      updatedAt: sql`now()`,
      lastStripeEventId: eventId,
    })
    .where(and(eq(stripeCharges.siteId, siteId), eq(stripeCharges.stripeChargeId, chargeId)));
  return { status: 'processed' };
}

export async function dispatchEvent(
  db: DBOrTx,
  siteId: number,
  event: Stripe.Event,
  stripeClient?: Stripe,
  options?: StripeRouterOptions,
): Promise<DispatchResult> {
  try {
    const ctx = await ensureSiteStripeContext(db, siteId, options?.siteStripeContext);
    if (!ctx) return { status: 'ignored', reason: 'site_not_found' };

    switch (event.type) {
      case 'customer.created':
      case 'customer.updated': {
        const res = await upsertCustomer(
          db,
          siteId,
          event.data.object as Stripe.Customer,
          event.id,
          {
            siteStripeContext: ctx,
            ownershipId: options?.ownershipId ?? null,
          },
        );
        if (!res.applied) return { status: 'ignored', reason: 'stripe_app_mismatch' };
        return { status: 'processed' };
      }
      case 'customer.deleted': {
        // Stripe deletes are rare; historical attribution data outlives
        // the customer in Stripe's live view. Acknowledge without writing.
        return { status: 'ignored', reason: 'customer.deleted not persisted' };
      }
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        const res = await syncSubscriptionOrDetach(
          db,
          siteId,
          event.data.object as Stripe.Subscription,
          event.id,
          {
            siteStripeContext: ctx,
            onlyIfNotDetached: true,
            ownershipId: options?.ownershipId ?? null,
          },
        );
        if (!res.applied) return { status: 'ignored', reason: 'stripe_app_mismatch' };
        return { status: 'processed' };
      }
      case 'invoice.paid':
      case 'invoice.payment_succeeded':
      case 'invoice.payment_failed':
      case 'invoice.finalized':
      case 'invoice.voided': {
        const res = await upsertInvoice(
          db,
          siteId,
          event.data.object as Stripe.Invoice,
          event.id,
          stripeClient,
          {
            siteStripeContext: ctx,
            fetchPiOnPrimary: true,
            ownershipId: options?.ownershipId ?? null,
          },
        );
        if (!res.applied) return { status: 'ignored', reason: 'stripe_app_mismatch' };
        return { status: 'processed' };
      }
      case 'charge.succeeded': {
        const charge = event.data.object as Stripe.Charge;
        const { productType, applied } = await upsertCharge(db, siteId, charge, event.id, {
          siteStripeContext: ctx,
          stripeClient,
          fetchPiOnPrimary: true,
          ownershipId: options?.ownershipId ?? null,
        });
        if (!applied) return { status: 'ignored', reason: 'stripe_app_mismatch' };
        // S8d: forward the digested successful charge as a domain event
        // (tail-only addition - no billing/classification logic touched).
        // Only charge.succeeded emits: charge.updated/captured re-digest the
        // same charge and would re-notify. Webhook event ids are unique per
        // site, so one Stripe event = at most one emit; backfill/reconcile
        // writes never pass through here, so history imports stay silent.
        const chargeAny = charge as any;
        const rawEmail = chargeAny.billing_details?.email ?? charge.receipt_email ?? null;
        await emitSiteEvent(
          siteId,
          'payments.charge.succeeded',
          {
            stripeEventId: event.id,
            stripeEventType: event.type,
            chargeId: charge.id,
            customerId: charge.customer
              ? typeof charge.customer === 'string'
                ? charge.customer
                : charge.customer.id
              : null,
            customerEmail:
              typeof rawEmail === 'string' && rawEmail.trim()
                ? rawEmail.trim().toLowerCase()
                : null,
            amountCents: charge.amount_captured || charge.amount || 0,
            currency: charge.currency ?? null,
            productType,
          },
          db,
        );
        return { status: 'processed' };
      }
      case 'charge.updated':
      case 'charge.captured': {
        const res = await upsertCharge(db, siteId, event.data.object as Stripe.Charge, event.id, {
          siteStripeContext: ctx,
          stripeClient,
          fetchPiOnPrimary: true,
          ownershipId: options?.ownershipId ?? null,
        });
        if (!res.applied) return { status: 'ignored', reason: 'stripe_app_mismatch' };
        return { status: 'processed' };
      }
      case 'charge.refunded':
      case 'refund.created':
      case 'refund.updated': {
        const obj = event.data.object as Stripe.Charge | Stripe.Refund;
        if ((obj as Stripe.Charge).object === 'charge') {
          const ch = obj as Stripe.Charge;
          const evalResult = await evaluateChargeForSite(db, siteId, ch, ctx, {
            siteStripeContext: ctx,
            stripeClient,
            fetchPiOnPrimary: true,
            allowExistingChargeRow: true,
          });
          if (!evalResult.matched) {
            return { status: 'ignored', reason: 'stripe_app_mismatch' };
          }
          const appliedRefunds: Stripe.Refund[] = [];
          for (const r of ch.refunds?.data ?? []) {
            const res = await upsertRefund(db, siteId, r, event.id, {
              siteStripeContext: ctx,
              stripeClient,
              fetchPiOnPrimary: true,
              parentChargeMatched: true,
              ownershipId: options?.ownershipId ?? null,
            });
            if (res.applied) appliedRefunds.push(r);
          }
          // The embedded refunds list is paginated (≤10). If a charge has more,
          // page through the rest via the API so refunds 11+ aren't dropped.
          // Needs the site's API client; if absent (no key), individual
          // refund.created events are the fallback.
          if (ch.refunds?.has_more && stripeClient) {
            for await (const r of stripeClient.refunds.list({ charge: ch.id, limit: 100 })) {
              await upsertRefund(db, siteId, r, event.id, {
                siteStripeContext: ctx,
                stripeClient,
                fetchPiOnPrimary: true,
                parentChargeMatched: true,
                ownershipId: options?.ownershipId ?? null,
              });
            }
          }
          if (
            (ch.refunds?.data ?? []).length > 0 &&
            appliedRefunds.length === 0 &&
            !ch.refunds?.has_more
          ) {
            return { status: 'ignored', reason: 'stripe_app_mismatch' };
          }
          // S8d: forward the digested refund(s) as a domain event (tail-only).
          await emitSiteEvent(
            siteId,
            'payments.refund.created',
            {
              stripeEventId: event.id,
              stripeEventType: event.type,
              chargeId: ch.id,
              currency: ch.currency ?? null,
              refunds: appliedRefunds.map((r) => ({
                refundId: r.id,
                amountCents: r.amount || 0,
                status: r.status ?? null,
                reason: r.reason || null,
              })),
            },
            db,
          );
        } else {
          const refund = obj as Stripe.Refund;
          const res = await upsertRefund(db, siteId, refund, event.id, {
            siteStripeContext: ctx,
            stripeClient,
            fetchPiOnPrimary: true,
            ownershipId: options?.ownershipId ?? null,
          });
          if (!res.applied) {
            return { status: 'ignored', reason: 'stripe_app_mismatch' };
          }
          await emitSiteEvent(
            siteId,
            'payments.refund.created',
            {
              stripeEventId: event.id,
              stripeEventType: event.type,
              chargeId: refund.charge
                ? typeof refund.charge === 'string'
                  ? refund.charge
                  : refund.charge.id
                : null,
              currency: refund.currency ?? null,
              refunds: [
                {
                  refundId: refund.id,
                  amountCents: refund.amount || 0,
                  status: refund.status ?? null,
                  reason: refund.reason || null,
                },
              ],
            },
            db,
          );
        }
        return { status: 'processed' };
      }
      case 'charge.dispute.funds_withdrawn':
      case 'charge.dispute.closed': {
        return handleDispute(db, siteId, event, ctx, stripeClient, options);
      }
      case 'payment_intent.succeeded': {
        return handlePaymentIntent(
          db,
          siteId,
          event.data.object as Stripe.PaymentIntent,
          event.id,
          ctx,
          options,
        );
      }
      default:
        return { status: 'ignored', reason: `unhandled event type: ${event.type}` };
    }
  } catch (err) {
    // Provider/database details stay in server diagnostics, never in the
    // persisted webhook reservation or an API response. The bounded error
    // identity (type + message, truncated) is logged so a permanently
    // failing event is diagnosable instead of silently dead.
    const detail = err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 500) : 'unknown';
    console.error('[Stripe Router] dispatch_failed', {
      eventType: event.type,
      eventId: event.id,
      siteId,
      error: detail,
    });
    return { status: 'failed', error: 'stripe_event_dispatch_failed' };
  }
}
