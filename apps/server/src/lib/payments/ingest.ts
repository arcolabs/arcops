import crypto from 'node:crypto';
import { and, asc, desc, eq, ne, or, sql, type SQL } from 'drizzle-orm';
import type { DBOrTx } from '@/db/types';
import {
  productUsers,
  productUserVisitors,
  sessions,
  stripeCharges,
  stripeCustomers,
  stripeRefunds,
  stripeSubscriptions,
  stripeWebhookEvents,
  visitorEmails,
} from '@/db/schema';
import { emitSiteEvent } from '@/lib/events/emit';
import { resolveEventIdentity, upsertProductIdentity } from '@/lib/growth/identity';
import { mrrCentsFromPlan } from '@/lib/stripe-types';
import {
  verifyPaymentWebhookAuth,
  type NormalizedPaymentEvent,
  type PaymentEventKind,
} from './contracts';

export { verifyPaymentWebhookAuth };

export function sha256Lower(input: string): string {
  return crypto.createHash('sha256').update(input.trim().toLowerCase()).digest('hex');
}

export type SessionAttributionSnapshot = {
  sessionId: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  referrerDomain: string | null;
  landingPath: string | null;
};

export type ResolvedPaymentAttribution = {
  visitorId: string | null;
  first: SessionAttributionSnapshot;
  last: SessionAttributionSnapshot;
};

const EMPTY_SNAPSHOT: SessionAttributionSnapshot = {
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
): SessionAttributionSnapshot {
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

/**
 * Unified customer attribution resolver shared across Stripe and external
 * payment ingestion (OxaPay, Waffo, MoR, server-side ledger push).
 *
 * Resolves `last` (conversion touch) and `first` (acquisition touch) from:
 *   1. Explicit `sessionId` -> `sessions`
 *   2. Explicit `visitorId` -> `sessions`
 *   3. `productUserId` -> `product_user_visitors` / `product_users.first_visitor_id` -> `sessions`
 *   4. `email` (`email_hash`) -> `visitor_emails` / `product_users` -> `sessions`
 */
export async function resolveCustomerAttribution(
  db: DBOrTx,
  siteId: number,
  input: {
    visitorId?: string | null;
    sessionId?: string | null;
    productUserId?: number | null;
    email?: string | null;
  },
): Promise<ResolvedPaymentAttribution> {
  const metaVisitor = input.visitorId?.trim() || null;
  const metaSession = input.sessionId?.trim() || null;

  let lastRow: typeof sessions.$inferSelect | null = null;
  let firstRow: typeof sessions.$inferSelect | null = null;
  let resolvedVisitorId: string | null = metaVisitor;

  // 1. Explicit session ID
  if (metaSession) {
    const [row] = await db
      .select()
      .from(sessions)
      .where(and(eq(sessions.id, metaSession), eq(sessions.siteId, siteId)));
    lastRow = row ?? null;
    if (lastRow) resolvedVisitorId = lastRow.visitorId;
  }

  // 2. Explicit visitor ID
  if (!lastRow && metaVisitor) {
    const [row] = await db
      .select()
      .from(sessions)
      .where(and(eq(sessions.siteId, siteId), eq(sessions.visitorId, metaVisitor)))
      .orderBy(desc(sessions.startedAt))
      .limit(1);
    lastRow = row ?? null;
  }

  // 3. Product User ID bridge (handles server-side webhooks like OxaPay / Waffo
  //    where the product backend knows user_id from ts.identify)
  if (!resolvedVisitorId && input.productUserId != null) {
    const [earliestLink] = await db
      .select({ visitorId: productUserVisitors.visitorId })
      .from(productUserVisitors)
      .where(
        and(
          eq(productUserVisitors.siteId, siteId),
          eq(productUserVisitors.productUserId, input.productUserId),
        ),
      )
      .orderBy(asc(productUserVisitors.firstSeenAt))
      .limit(1);

    if (earliestLink?.visitorId) {
      resolvedVisitorId = earliestLink.visitorId;
    } else {
      const [userRow] = await db
        .select({ firstVisitorId: productUsers.firstVisitorId })
        .from(productUsers)
        .where(and(eq(productUsers.siteId, siteId), eq(productUsers.id, input.productUserId)))
        .limit(1);
      if (userRow?.firstVisitorId) {
        resolvedVisitorId = userRow.firstVisitorId;
      }
    }
  }

  // 4. Email fallback bridge (via visitor_emails or product_users.email_hash)
  if (!resolvedVisitorId && input.email) {
    const emailHash = sha256Lower(input.email);
    const [bound] = await db
      .select({ visitorId: visitorEmails.visitorId })
      .from(visitorEmails)
      .where(and(eq(visitorEmails.siteId, siteId), eq(visitorEmails.emailHash, emailHash)))
      .orderBy(asc(visitorEmails.firstSeenAt))
      .limit(1);

    if (bound?.visitorId) {
      resolvedVisitorId = bound.visitorId;
    } else {
      const [userByEmail] = await db
        .select({
          id: productUsers.id,
          firstVisitorId: productUsers.firstVisitorId,
        })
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
  }

  // Populate firstRow (acquisition) and lastRow (conversion) for resolvedVisitorId
  if (resolvedVisitorId) {
    if (!firstRow) {
      const [earliest] = await db
        .select()
        .from(sessions)
        .where(and(eq(sessions.siteId, siteId), eq(sessions.visitorId, resolvedVisitorId)))
        .orderBy(asc(sessions.startedAt))
        .limit(1);
      firstRow = earliest ?? null;
    }
    if (!lastRow) {
      const [latest] = await db
        .select()
        .from(sessions)
        .where(and(eq(sessions.siteId, siteId), eq(sessions.visitorId, resolvedVisitorId)))
        .orderBy(desc(sessions.startedAt))
        .limit(1);
      lastRow = latest ?? firstRow ?? null;
    }
  }

  return {
    visitorId: resolvedVisitorId,
    last: snapshotFromSession(lastRow, metaSession),
    first: snapshotFromSession(firstRow),
  };
}

function buildScopedChargeId(provider: string, externalChargeId: string): string {
  const clean = externalChargeId.trim();
  if (provider === 'stripe') return clean;
  const prefix = `${provider}:`;
  return clean.toLowerCase().startsWith(prefix) ? clean : `${prefix}${clean}`;
}

function buildScopedRefundId(provider: string, externalRefundId: string | null): string {
  const clean = externalRefundId?.trim() ?? '';
  if (!clean) {
    throw new Error('external_refund_id is required for refund ingestion');
  }
  const prefix = `${provider}:ref:`;
  return clean.toLowerCase().startsWith(prefix) ? clean : `${prefix}${clean}`;
}

function buildScopedSubscriptionId(
  provider: string,
  externalSubscriptionId: string | null,
): string {
  const clean = externalSubscriptionId?.trim() ?? '';
  if (!clean) {
    throw new Error('external_subscription_id is required for subscription ingestion');
  }
  if (provider === 'stripe') return clean;
  const prefix = `${provider}:`;
  return clean.toLowerCase().startsWith(prefix) ? clean : `${prefix}${clean}`;
}

async function resolveCanonicalStripeChargeId(
  tx: DBOrTx,
  siteId: number,
  provider: string,
  chargeId: string,
): Promise<string> {
  if (provider !== 'stripe' || !chargeId.startsWith('pi_')) return chargeId;
  const [synced] = await tx
    .select({ chargeId: stripeCharges.stripeChargeId })
    .from(stripeCharges)
    .where(
      and(
        eq(stripeCharges.siteId, siteId),
        eq(stripeCharges.stripePaymentIntentId, chargeId),
        ne(stripeCharges.stripeChargeId, chargeId),
        // Only a settled Stripe charge is the canonical row: a failed attempt on the
        // same intent must not be promoted by a later success report.
        eq(stripeCharges.status, 'succeeded'),
      ),
    )
    .orderBy(desc(stripeCharges.capturedAt))
    .limit(1);
  return synced?.chargeId ?? chargeId;
}

async function resolveOrMintCustomerId(
  tx: DBOrTx,
  siteId: number,
  event: NormalizedPaymentEvent,
  productUserId: number | null,
  emailHash: string | null,
): Promise<string> {
  if (event.customer.externalCustomerId) {
    const raw = event.customer.externalCustomerId.trim();
    if (event.provider === 'stripe' || raw.startsWith(`${event.provider}:`)) {
      return raw;
    }
    return `${event.provider}:cust:${raw}`;
  }

  // If this user or email already has a customer row on this site, unite
  // repeat top-ups and cross-rail payments under the same customer identity.
  const matchConditions: SQL[] = [];
  if (productUserId != null) {
    matchConditions.push(eq(stripeCustomers.productUserId, productUserId));
  }
  if (emailHash) {
    matchConditions.push(eq(stripeCustomers.emailHash, emailHash));
  }

  if (matchConditions.length > 0) {
    const [existing] = await tx
      .select({ stripeCustomerId: stripeCustomers.stripeCustomerId })
      .from(stripeCustomers)
      .where(
        and(
          eq(stripeCustomers.siteId, siteId),
          matchConditions.length === 1 ? matchConditions[0]! : or(...matchConditions),
        ),
      )
      .orderBy(asc(stripeCustomers.createdAt))
      .limit(1);
    if (existing?.stripeCustomerId) {
      return existing.stripeCustomerId;
    }
  }

  if (event.customer.userExternalId) {
    return `${event.provider}:usr:${event.customer.userExternalId}`;
  }
  if (emailHash) {
    return `${event.provider}:em:${emailHash.slice(0, 20)}`;
  }
  if (event.customer.visitorId) {
    return `${event.provider}:vis:${event.customer.visitorId.slice(0, 32)}`;
  }
  return `${event.provider}:anon:${event.externalChargeId}`;
}

export type PaymentIngestItemResult = {
  provider: string;
  kind: PaymentEventKind;
  charge_id: string;
  refund_id?: string | null;
  subscription_id?: string | null;
  customer_id: string;
  amount_cents: number;
  currency: string;
  original_currency: string | null;
  amount_usd_cents: number | null;
  duplicate: boolean;
  attributed_visitor_id: string | null;
  attributed_utm_source: string | null;
};

export async function ingestPaymentItem(
  db: DBOrTx,
  siteId: number,
  event: NormalizedPaymentEvent,
): Promise<PaymentIngestItemResult> {
  return db.transaction(async (tx): Promise<PaymentIngestItemResult> => {
    const email = event.customer.email?.trim().toLowerCase() || null;
    const emailHash = email ? sha256Lower(email) : null;

    // 1. Upsert canonical product user / account if supplied
    if (event.customer.userExternalId || event.customer.accountExternalId) {
      await upsertProductIdentity(
        tx,
        siteId,
        {
          user: event.customer.userExternalId
            ? { id: event.customer.userExternalId, email: email ?? undefined }
            : undefined,
          account: event.customer.accountExternalId
            ? {
                id: event.customer.accountExternalId,
                name: event.customer.accountName ?? undefined,
                plan: event.customer.accountPlan ?? undefined,
              }
            : undefined,
          visitor_id: event.customer.visitorId ?? undefined,
          session_id: event.customer.sessionId ?? undefined,
        },
        { trusted: true, allowStripeLink: false },
      );
    }

    let { productUserId, productAccountId } = await resolveEventIdentity(tx, siteId, {
      visitorId: event.customer.visitorId || '',
      userExternalId: event.customer.userExternalId ?? undefined,
      accountExternalId: event.customer.accountExternalId ?? undefined,
    });

    // Fallback: if email matches an existing product_users row on this site, link it
    if (productUserId == null && emailHash) {
      const [userByEmail] = await tx
        .select({ id: productUsers.id })
        .from(productUsers)
        .where(and(eq(productUsers.siteId, siteId), eq(productUsers.emailHash, emailHash)))
        .orderBy(asc(productUsers.firstSeenAt))
        .limit(1);
      if (userByEmail?.id) {
        productUserId = userByEmail.id;
      }
    }

    // 2. Resolve first-touch and last-touch attribution from sessions
    const attr = await resolveCustomerAttribution(tx, siteId, {
      visitorId: event.customer.visitorId,
      sessionId: event.customer.sessionId,
      productUserId,
      email,
    });

    // If attribution found a visitorId and we didn't have productUserId yet, re-check
    if (productUserId == null && attr.visitorId) {
      const resolved = await resolveEventIdentity(tx, siteId, {
        visitorId: attr.visitorId,
      });
      productUserId = resolved.productUserId;
      productAccountId = productAccountId ?? resolved.productAccountId;
    }

    // 3. Resolve canonical payment identifiers & record webhook/ingest ledger BEFORE
    // mutating stripe_customers so exact replays never create orphan customer rows
    // and state transitions (pending -> succeeded) reuse the existing customer identity.
    const reportedChargeId = buildScopedChargeId(event.provider, event.externalChargeId);
    // A product may report a Stripe payment by its payment intent (`pi_`) after the
    // Stripe webhook already stored it under its charge id (`ch_`). Resolve to that
    // canonical row so one payment stays one row and refunds join the same charge
    // (CronPulse revenue showed 2x before this, 2026-12-08).
    const scopedChargeId = await resolveCanonicalStripeChargeId(
      tx,
      siteId,
      event.provider,
      reportedChargeId,
    );
    const scopedRefundId =
      event.kind === 'refund' ? buildScopedRefundId(event.provider, event.externalRefundId) : null;
    const scopedSubscriptionId =
      event.kind === 'subscription_active' || event.kind === 'subscription_canceled'
        ? buildScopedSubscriptionId(event.provider, event.externalSubscriptionId)
        : null;
    // Keep full identifier + terminal status without truncation (`stripe_event_id`
    // is unbounded `text`) so max-length 200-char IDs never collide across statuses.
    const syntheticEventId = `${event.provider}:evt:${event.kind}:${
      event.kind === 'refund'
        ? `${event.externalRefundId!}:${event.status}`
        : scopedSubscriptionId
          ? `${scopedSubscriptionId}:${event.occurredAt.getTime()}`
          : `${event.externalChargeId}:${event.status}`
    }`;

    const insertedLedgerEvents = await tx
      .insert(stripeWebhookEvents)
      .values({
        siteId,
        stripeEventId: syntheticEventId,
        eventType: `${event.provider}.${event.kind}.${event.status}`,
        status: 'processed',
        payloadJson: {
          provider: event.provider,
          kind: event.kind,
          external_charge_id: event.externalChargeId,
          external_refund_id: event.externalRefundId,
          external_subscription_id: event.externalSubscriptionId,
          amount_cents: event.amountCents,
          currency: event.currency,
          original_currency: event.originalCurrency,
          amount_usd_cents: event.amountUsdCents,
          product_type: event.productType,
          interval: event.interval,
          interval_count: event.intervalCount,
        },
        processedAt: new Date(),
      })
      .onConflictDoNothing({
        target: [stripeWebhookEvents.siteId, stripeWebhookEvents.stripeEventId],
      })
      .returning({ id: stripeWebhookEvents.id });
    const isExactEventReplay = insertedLedgerEvents.length === 0;

    // Look up existing entity rows up front to reuse customer identity and short-circuit
    // exact replays BEFORE inserting into stripe_customers.
    const [existingCharge] =
      event.kind === 'charge' || event.kind === 'refund'
        ? await tx
            .select({
              status: stripeCharges.status,
              stripeCustomerId: stripeCharges.stripeCustomerId,
            })
            .from(stripeCharges)
            .where(
              and(
                eq(stripeCharges.siteId, siteId),
                eq(stripeCharges.stripeChargeId, scopedChargeId),
              ),
            )
            .limit(1)
        : [undefined];

    const [existingRefund] =
      event.kind === 'refund' && scopedRefundId
        ? await tx
            .select({ status: stripeRefunds.status })
            .from(stripeRefunds)
            .where(
              and(
                eq(stripeRefunds.siteId, siteId),
                eq(stripeRefunds.stripeRefundId, scopedRefundId),
              ),
            )
            .limit(1)
        : [undefined];

    const [existingSub] =
      (event.kind === 'subscription_active' || event.kind === 'subscription_canceled') &&
      scopedSubscriptionId
        ? await tx
            .select({
              status: stripeSubscriptions.status,
              stripeCustomerId: stripeSubscriptions.stripeCustomerId,
              planAmountCents: stripeSubscriptions.planAmountCents,
              planInterval: stripeSubscriptions.planInterval,
              planIntervalCount: stripeSubscriptions.planIntervalCount,
              lastStripeEventId: stripeSubscriptions.lastStripeEventId,
              canceledAt: stripeSubscriptions.canceledAt,
              currentPeriodStart: stripeSubscriptions.currentPeriodStart,
              createdAt: stripeSubscriptions.createdAt,
            })
            .from(stripeSubscriptions)
            .where(
              and(
                eq(stripeSubscriptions.siteId, siteId),
                eq(stripeSubscriptions.stripeSubscriptionId, scopedSubscriptionId),
              ),
            )
            .limit(1)
        : [undefined];

    const existingEntityCustomerId =
      event.kind === 'subscription_active' || event.kind === 'subscription_canceled'
        ? (existingSub?.stripeCustomerId ?? null)
        : (existingCharge?.stripeCustomerId ?? null);

    // Early-return exact replays and Stripe-synced pi_->ch_ duplicates before
    // upserting stripe_customers so replays never create orphan customer rows.
    if (event.kind === 'refund' && isExactEventReplay && existingRefund) {
      const replayCustomerId =
        existingEntityCustomerId ??
        (await resolveOrMintCustomerId(tx, siteId, event, productUserId, emailHash));
      return {
        provider: event.provider,
        kind: 'refund',
        charge_id: scopedChargeId,
        refund_id: scopedRefundId!,
        customer_id: replayCustomerId,
        amount_cents: event.amountCents,
        currency: event.currency,
        original_currency: event.originalCurrency,
        amount_usd_cents: event.amountUsdCents,
        duplicate: true,
        attributed_visitor_id: attr.visitorId,
        attributed_utm_source: attr.first.utmSource ?? attr.first.referrerDomain,
      };
    }

    if (
      event.kind === 'charge' &&
      (scopedChargeId !== reportedChargeId || (isExactEventReplay && existingCharge))
    ) {
      const replayCustomerId =
        existingEntityCustomerId ??
        (await resolveOrMintCustomerId(tx, siteId, event, productUserId, emailHash));
      return {
        provider: event.provider,
        kind: 'charge',
        charge_id: scopedChargeId,
        customer_id: replayCustomerId,
        amount_cents: event.amountCents,
        currency: event.currency,
        original_currency: event.originalCurrency,
        amount_usd_cents: event.amountUsdCents,
        duplicate: true,
        attributed_visitor_id: attr.visitorId,
        attributed_utm_source: attr.first.utmSource ?? attr.first.referrerDomain,
      };
    }

    if (
      (event.kind === 'subscription_active' || event.kind === 'subscription_canceled') &&
      isExactEventReplay &&
      existingSub
    ) {
      const replayCustomerId =
        existingEntityCustomerId ??
        (await resolveOrMintCustomerId(tx, siteId, event, productUserId, emailHash));
      return {
        provider: event.provider,
        kind: event.kind,
        charge_id: scopedChargeId,
        subscription_id: scopedSubscriptionId!,
        customer_id: replayCustomerId,
        amount_cents: event.amountCents,
        currency: event.currency,
        original_currency: event.originalCurrency,
        amount_usd_cents: event.amountUsdCents,
        duplicate: true,
        attributed_visitor_id: attr.visitorId,
        attributed_utm_source: attr.first.utmSource ?? attr.first.referrerDomain,
      };
    }

    // 4. Resolve or reuse customer ID and upsert stripe_customers
    const customerId =
      existingEntityCustomerId ??
      (await resolveOrMintCustomerId(tx, siteId, event, productUserId, emailHash));

    await tx
      .insert(stripeCustomers)
      .values({
        siteId,
        stripeCustomerId: customerId,
        email,
        emailHash,
        productUserId,
        productAccountId,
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
        createdAt: event.occurredAt,
        lastStripeEventId: syntheticEventId,
      })
      .onConflictDoUpdate({
        target: [stripeCustomers.siteId, stripeCustomers.stripeCustomerId],
        set: {
          email: sql`COALESCE(excluded.email, ${stripeCustomers.email})`,
          emailHash: sql`COALESCE(excluded.email_hash, ${stripeCustomers.emailHash})`,
          productUserId: sql`COALESCE(excluded.product_user_id, ${stripeCustomers.productUserId})`,
          productAccountId: sql`COALESCE(excluded.product_account_id, ${stripeCustomers.productAccountId})`,
          firstVisitorId: sql`COALESCE(${stripeCustomers.firstVisitorId}, excluded.first_visitor_id)`,
          firstSessionId: sql`COALESCE(${stripeCustomers.firstSessionId}, excluded.first_session_id)`,
          firstUtmSource: sql`COALESCE(${stripeCustomers.firstUtmSource}, excluded.first_utm_source)`,
          firstUtmMedium: sql`COALESCE(${stripeCustomers.firstUtmMedium}, excluded.first_utm_medium)`,
          firstUtmCampaign: sql`COALESCE(${stripeCustomers.firstUtmCampaign}, excluded.first_utm_campaign)`,
          firstReferrerDomain: sql`COALESCE(${stripeCustomers.firstReferrerDomain}, excluded.first_referrer_domain)`,
          firstLandingPath: sql`COALESCE(${stripeCustomers.firstLandingPath}, excluded.first_landing_path)`,
          lastUtmSource: sql`COALESCE(excluded.last_utm_source, ${stripeCustomers.lastUtmSource})`,
          lastUtmMedium: sql`COALESCE(excluded.last_utm_medium, ${stripeCustomers.lastUtmMedium})`,
          lastUtmCampaign: sql`COALESCE(excluded.last_utm_campaign, ${stripeCustomers.lastUtmCampaign})`,
          lastReferrerDomain: sql`COALESCE(excluded.last_referrer_domain, ${stripeCustomers.lastReferrerDomain})`,
          lastLandingPath: sql`COALESCE(excluded.last_landing_path, ${stripeCustomers.lastLandingPath})`,
          updatedAt: sql`now()`,
          lastStripeEventId: sql`excluded.last_stripe_event_id`,
        },
      });

    if (event.kind === 'refund') {
      const canonicalRefundId = scopedRefundId!;
      await tx
        .insert(stripeRefunds)
        .values({
          siteId,
          stripeRefundId: canonicalRefundId,
          stripeChargeId: scopedChargeId,
          amountCents: event.amountCents,
          kind: 'refund',
          status: event.status,
          reason: event.reason,
          createdAt: event.occurredAt,
          lastStripeEventId: syntheticEventId,
        })
        .onConflictDoUpdate({
          target: [stripeRefunds.siteId, stripeRefunds.stripeRefundId],
          set: {
            amountCents: sql`CASE WHEN ${stripeRefunds.status} = 'succeeded' THEN ${stripeRefunds.amountCents} ELSE excluded.amount_cents END`,
            status: sql`CASE WHEN ${stripeRefunds.status} = 'succeeded' THEN ${stripeRefunds.status} ELSE excluded.status END`,
            lastStripeEventId: syntheticEventId,
          },
        });

      const transitionedToSucceeded =
        event.status === 'succeeded' && existingRefund?.status !== 'succeeded';
      const isDuplicate = Boolean(
        existingRefund &&
        (existingRefund.status === 'succeeded' || existingRefund.status === event.status),
      );

      if (transitionedToSucceeded) {
        await emitSiteEvent(
          siteId,
          'payments.refund.created',
          {
            stripeEventId: syntheticEventId,
            stripeEventType: `${event.provider}.refund.created`,
            provider: event.provider,
            chargeId: scopedChargeId,
            currency: event.currency,
            refunds: [
              {
                refundId: canonicalRefundId,
                amountCents: event.amountCents,
                status: 'succeeded',
                reason: event.reason,
              },
            ],
          },
          tx,
        );
      }

      return {
        provider: event.provider,
        kind: 'refund',
        charge_id: scopedChargeId,
        refund_id: canonicalRefundId,
        customer_id: customerId,
        amount_cents: event.amountCents,
        currency: event.currency,
        original_currency: event.originalCurrency,
        amount_usd_cents: event.amountUsdCents,
        duplicate: isDuplicate,
        attributed_visitor_id: attr.visitorId,
        attributed_utm_source: attr.first.utmSource ?? attr.first.referrerDomain,
      };
    }

    if (event.kind === 'subscription_active' || event.kind === 'subscription_canceled') {
      const subId = scopedSubscriptionId!;

      const isActive = event.kind === 'subscription_active';
      const targetStatus = isActive ? 'active' : 'canceled';
      const normalizedPlanAmountCents = isActive
        ? (event.amountUsdCents ?? event.amountCents)
        : event.amountCents > 0
          ? (event.amountUsdCents ?? event.amountCents)
          : null;
      const computedMrrCents =
        isActive && event.interval
          ? mrrCentsFromPlan(
              normalizedPlanAmountCents ?? event.amountCents,
              event.interval,
              event.intervalCount ?? 1,
            )
          : 0;

      const parsedLastEventAtMs = (() => {
        const rawId = existingSub?.lastStripeEventId ?? '';
        const tailMatch = rawId.match(/:(\d{10,16})$/);
        if (!tailMatch) return null;
        const parsed = Number(tailMatch[1]);
        return Number.isFinite(parsed) ? parsed : null;
      })();
      const existingWatermarkMs = Math.max(
        existingSub?.canceledAt?.getTime() ?? 0,
        existingSub?.currentPeriodStart?.getTime() ?? 0,
        existingSub?.createdAt?.getTime() ?? 0,
        parsedLastEventAtMs ?? 0,
      );
      const isStaleReactivation = Boolean(
        existingSub &&
        isActive &&
        existingSub.status === 'canceled' &&
        (!existingSub.canceledAt || event.occurredAt.getTime() <= existingSub.canceledAt.getTime()),
      );
      const isOlderPeriod = Boolean(
        existingSub?.currentPeriodStart &&
        event.currentPeriodStart &&
        event.currentPeriodStart.getTime() < existingSub.currentPeriodStart.getTime(),
      );
      const isOutOfOrderStale = Boolean(
        existingSub && existingWatermarkMs > 0 && event.occurredAt.getTime() < existingWatermarkMs,
      );
      const skipSubMutation = Boolean(
        existingSub &&
        (isExactEventReplay || isStaleReactivation || isOlderPeriod || isOutOfOrderStale),
      );

      if (!skipSubMutation) {
        await tx
          .insert(stripeSubscriptions)
          .values({
            siteId,
            stripeSubscriptionId: subId,
            stripeCustomerId: customerId,
            status: targetStatus,
            planAmountCents: normalizedPlanAmountCents,
            planInterval: event.interval,
            planIntervalCount: event.intervalCount,
            mrrCents: computedMrrCents,
            currentPeriodStart: event.currentPeriodStart,
            currentPeriodEnd: event.currentPeriodEnd,
            startedAt: isActive ? event.occurredAt : null,
            canceledAt: isActive ? null : (event.canceledAt ?? event.occurredAt),
            cancelAtPeriodEnd: event.cancelAtPeriodEnd,
            createdAt: event.occurredAt,
            lastStripeEventId: syntheticEventId,
          })
          .onConflictDoUpdate({
            target: [stripeSubscriptions.siteId, stripeSubscriptions.stripeSubscriptionId],
            set: {
              stripeCustomerId: sql`COALESCE(excluded.stripe_customer_id, ${stripeSubscriptions.stripeCustomerId})`,
              status: targetStatus,
              planAmountCents: sql`COALESCE(excluded.plan_amount_cents, ${stripeSubscriptions.planAmountCents})`,
              planInterval: sql`COALESCE(excluded.plan_interval, ${stripeSubscriptions.planInterval})`,
              planIntervalCount: sql`COALESCE(excluded.plan_interval_count, ${stripeSubscriptions.planIntervalCount})`,
              mrrCents: computedMrrCents,
              currentPeriodStart: sql`COALESCE(excluded.current_period_start, ${stripeSubscriptions.currentPeriodStart})`,
              currentPeriodEnd: sql`COALESCE(excluded.current_period_end, ${stripeSubscriptions.currentPeriodEnd})`,
              startedAt: sql`COALESCE(${stripeSubscriptions.startedAt}, excluded.started_at)`,
              canceledAt: isActive
                ? null
                : sql`COALESCE(excluded.canceled_at, ${stripeSubscriptions.canceledAt})`,
              cancelAtPeriodEnd: event.cancelAtPeriodEnd,
              updatedAt: sql`now()`,
              lastStripeEventId: sql`excluded.last_stripe_event_id`,
            },
          });
      }

      const isDuplicate = Boolean(
        skipSubMutation ||
        (existingSub &&
          (existingSub.lastStripeEventId === syntheticEventId ||
            (existingSub.status === targetStatus &&
              (!isActive ||
                (existingSub.planAmountCents === normalizedPlanAmountCents &&
                  existingSub.planInterval === event.interval &&
                  existingSub.planIntervalCount === event.intervalCount))))),
      );

      return {
        provider: event.provider,
        kind: event.kind,
        charge_id: scopedChargeId,
        subscription_id: subId,
        customer_id: customerId,
        amount_cents: event.amountCents,
        currency: event.currency,
        original_currency: event.originalCurrency,
        amount_usd_cents: event.amountUsdCents,
        duplicate: isDuplicate,
        attributed_visitor_id: attr.visitorId,
        attributed_utm_source: attr.first.utmSource ?? attr.first.referrerDomain,
      };
    }

    // 5. Upsert charge in stripe_charges (guarding against stale status regressions)
    await tx
      .insert(stripeCharges)
      .values({
        siteId,
        stripeChargeId: scopedChargeId,
        stripePaymentIntentId:
          event.provider === 'stripe' && reportedChargeId.startsWith('pi_')
            ? reportedChargeId
            : null,
        stripeCustomerId: customerId,
        amountCents: event.amountCents,
        currency: event.currency,
        productType: event.productType,
        status: event.status,
        capturedAt: event.occurredAt,
        createdAt: event.occurredAt,
        lastStripeEventId: syntheticEventId,
      })
      .onConflictDoUpdate({
        target: [stripeCharges.siteId, stripeCharges.stripeChargeId],
        set: {
          stripeCustomerId: sql`COALESCE(excluded.stripe_customer_id, ${stripeCharges.stripeCustomerId})`,
          amountCents: sql`CASE WHEN ${stripeCharges.status} = 'succeeded' THEN ${stripeCharges.amountCents} ELSE excluded.amount_cents END`,
          currency: sql`CASE WHEN ${stripeCharges.status} = 'succeeded' THEN ${stripeCharges.currency} ELSE excluded.currency END`,
          productType: sql`COALESCE(excluded.product_type, ${stripeCharges.productType})`,
          status: sql`CASE WHEN ${stripeCharges.status} = 'succeeded' THEN ${stripeCharges.status} ELSE excluded.status END`,
          updatedAt: sql`now()`,
          lastStripeEventId: sql`excluded.last_stripe_event_id`,
        },
      });

    const transitionedToSucceeded =
      event.status === 'succeeded' && existingCharge?.status !== 'succeeded';
    const isDuplicate = Boolean(
      existingCharge &&
      (existingCharge.status === 'succeeded' || existingCharge.status === event.status),
    );

    if (transitionedToSucceeded) {
      await emitSiteEvent(
        siteId,
        'payments.charge.succeeded',
        {
          stripeEventId: syntheticEventId,
          stripeEventType: `${event.provider}.charge.succeeded`,
          provider: event.provider,
          chargeId: scopedChargeId,
          customerId,
          customerEmail: email,
          amountCents: event.amountCents,
          currency: event.currency,
          productType: event.productType,
        },
        tx,
      );
    }

    return {
      provider: event.provider,
      kind: 'charge',
      charge_id: scopedChargeId,
      customer_id: customerId,
      amount_cents: event.amountCents,
      currency: event.currency,
      original_currency: event.originalCurrency,
      amount_usd_cents: event.amountUsdCents,
      duplicate: isDuplicate,
      attributed_visitor_id: attr.visitorId,
      attributed_utm_source: attr.first.utmSource ?? attr.first.referrerDomain,
    };
  });
}

export async function ingestPaymentBatch(
  db: DBOrTx,
  siteId: number,
  events: NormalizedPaymentEvent[],
): Promise<{
  processed: number;
  duplicates: number;
  results: PaymentIngestItemResult[];
}> {
  const results: PaymentIngestItemResult[] = [];
  let processed = 0;
  let duplicates = 0;
  for (const ev of events) {
    const res = await ingestPaymentItem(db, siteId, ev);
    results.push(res);
    if (res.duplicate) duplicates += 1;
    else processed += 1;
  }
  return { processed, duplicates, results };
}
