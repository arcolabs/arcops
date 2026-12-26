// src/lib/db/platform-billing.ts
// Domain module split out of lib/db/tenant.ts (TenantDB stays the facade).
// Method bodies moved verbatim; `ctx` carries what they used to read via
// `this`: orgId, the raw db handle, and the org-scoped exec/lock/assert
// helpers (implementations remain in tenant.ts, the sole raw-db module).

import { TenantError, translateSchemaDrift } from './internal';
import type { RawDb, TenantScope } from './internal';
import {
  githubReleaseReceipts,
  organization,
  platformBillingCustomers,
  platformBillingEvents,
  platformProductAccessGrants,
  platformProductEntitlements,
  sites,
} from '@/db/schema';
import { emitEventWithDb } from '@/lib/events/emit-core';
import { and, eq, gt, isNull, lt, lte, or, sql } from 'drizzle-orm';

const PLATFORM_BILLING_EVENT_LEASE_MS = 5 * 60 * 1_000;

export type PlatformBillingEntitlementRow = {
  stripeSubscriptionId: string | null;
  stripePriceId?: string | null;
  subscriptionStatus: string;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  trialUsedAt: Date | null;
  trialStartedAt: Date | null;
  trialEndsAt: Date | null;
  cancelAtPeriodEnd: boolean;
  pastDueAt: Date | null;
  graceUntil: Date | null;
};

export type PlatformAccessGrantRow = {
  grantUid: string;
  kind: 'internal' | 'complimentary';
  startsAt: Date;
  expiresAt: Date;
};

export type PlatformCheckoutProvider = {
  retrievePendingSession: (sessionId: string) => Promise<
    | {
        state: 'open';
        session: {
          id: string;
          url: string;
          expiresAt: Date;
        };
      }
    | {
        state: 'complete';
      }
    | null
  >;
  createCustomer: () => Promise<{ id: string }>;
  /** Restate the visitor tied to this checkout on an existing customer. */
  stampAttribution?: (customerId: string) => Promise<void>;
  createSession: (input: {
    siteId: number;
    orgId: string;
    workspaceSlug: string;
    customerId: string;
    checkoutAttempt: number;
    trialEligible: boolean;
  }) => Promise<{
    id: string;
    url: string;
    expiresAt: Date;
  }>;
};

export type PlatformSubscriptionPersistenceInput = {
  siteId: number;
  stripeCustomerId: string;
  stripeSubscriptionId: string;
  stripePriceId: string;
  subscriptionStatus: string;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  trialStartedAt: Date | null;
  trialEndsAt: Date | null;
  cancelAtPeriodEnd: boolean;
  pastDueGraceMs: number;
  planCode: string;
  planTier?: 'starter' | 'pro';
  subscriptionAmountCents?: number | null;
  bundledCreditGrant?: {
    idempotencyKey: string;
    amountCents: number;
    livemode?: boolean;
  };
  event?: { id: string; createdAt: Date };
};

// Signed Arcops billing webhooks arrive before tenant identity can be
// trusted. These narrowly-scoped static verbs are the only platform-wide
// billing ledger access; subscription metadata must resolve to a TenantDB
// before any Product entitlement is mutated.
export async function reservePlatformBillingEvent(
  db: RawDb,
  input: {
    stripeEventId: string;
    eventType: string;
    eventCreatedAt: Date;
    livemode: boolean;
    payload: unknown;
  },
): Promise<{
  status: 'processing' | 'processed' | 'ignored' | 'rejected';
  duplicate: boolean;
}> {
  try {
    const receivedAt = new Date();
    const [reserved] = await db
      .insert(platformBillingEvents)
      .values({
        stripeEventId: input.stripeEventId,
        eventType: input.eventType,
        eventCreatedAt: input.eventCreatedAt,
        livemode: input.livemode,
        payloadJson: input.payload,
        receivedAt,
      })
      .onConflictDoNothing({ target: platformBillingEvents.stripeEventId })
      .returning({ id: platformBillingEvents.id });
    if (reserved) return { status: 'processing', duplicate: false };

    // A delivery already being processed owns a short lease. Stripe must
    // retry instead of allowing two workers to apply one event at once.
    // Failed attempts retry immediately; a crashed processing attempt can
    // be reclaimed only after the lease expires. Updating received_at is
    // the atomic lease renewal and keeps payload retention conservative.
    const staleBefore = new Date(receivedAt.getTime() - PLATFORM_BILLING_EVENT_LEASE_MS);
    const [reclaimed] = await db
      .update(platformBillingEvents)
      .set({
        status: 'processing',
        attempts: sql`${platformBillingEvents.attempts} + 1`,
        receivedAt,
        processedAt: null,
        errorCode: null,
      })
      .where(
        and(
          eq(platformBillingEvents.stripeEventId, input.stripeEventId),
          or(
            eq(platformBillingEvents.status, 'failed'),
            and(
              eq(platformBillingEvents.status, 'processing'),
              lt(platformBillingEvents.receivedAt, staleBefore),
            ),
          ),
        ),
      )
      .returning({ id: platformBillingEvents.id });
    if (reclaimed) return { status: 'processing', duplicate: false };

    const [prior] = await db
      .select({ status: platformBillingEvents.status })
      .from(platformBillingEvents)
      .where(eq(platformBillingEvents.stripeEventId, input.stripeEventId))
      .limit(1);
    if (
      prior?.status === 'processed' ||
      prior?.status === 'ignored' ||
      prior?.status === 'rejected'
    ) {
      // 'rejected' is terminal: the event can never succeed, so later
      // Stripe retries resolve as duplicates instead of being reclaimed
      // into another doomed processing attempt.
      return { status: prior.status, duplicate: true };
    }
    return { status: 'processing', duplicate: true };
  } catch (error: any) {
    translateSchemaDrift(error);
  }
}

export async function finalizePlatformBillingEvent(
  db: RawDb,
  stripeEventId: string,
  update: {
    status: 'processed' | 'ignored' | 'failed' | 'rejected';
    orgId?: string;
    siteId?: number;
    stripeSubscriptionId?: string;
    errorCode?: string;
  },
): Promise<void> {
  try {
    await db
      .update(platformBillingEvents)
      .set({
        status: update.status,
        orgId: update.orgId,
        siteId: update.siteId,
        stripeSubscriptionId: update.stripeSubscriptionId,
        errorCode: update.errorCode,
        processedAt: new Date(),
      })
      .where(eq(platformBillingEvents.stripeEventId, stripeEventId));
  } catch (error: any) {
    translateSchemaDrift(error);
  }
}

export async function listPlatformSubscriptionIds(db: RawDb, limit: number): Promise<string[]> {
  try {
    const rows = await db
      .select({ subscriptionId: platformProductEntitlements.stripeSubscriptionId })
      .from(platformProductEntitlements)
      .where(sql`
        ${platformProductEntitlements.stripeSubscriptionId} IS NOT NULL
        AND ${platformProductEntitlements.subscriptionStatus} NOT IN ('canceled', 'incomplete_expired')
      `)
      .limit(Math.min(Math.max(limit, 1), 500));
    return rows.flatMap((row) => (row.subscriptionId ? [row.subscriptionId] : []));
  } catch (error: any) {
    translateSchemaDrift(error);
  }
}

// Read back for the trial early-end decision (V1 §7): the Site's entitlement
// plus every verified release receipt, so the caller can count the free
// deliverables shipped inside the trial window. Site-keyed and platform-wide
// like the webhook ledger verbs above: the caller (a verified release landing)
// is not holding tenant identity.
export type PlatformTrialEndReadState = {
  orgId: string;
  stripeSubscriptionId: string | null;
  subscriptionStatus: string;
  trialStartedAt: Date | null;
  verifiedReceiptCreatedAts: Date[];
};

export async function platformTrialEndReadState(
  db: RawDb,
  siteId: number,
): Promise<PlatformTrialEndReadState | null> {
  try {
    const [entitlement] = await db
      .select({
        orgId: platformProductEntitlements.orgId,
        stripeSubscriptionId: platformProductEntitlements.stripeSubscriptionId,
        subscriptionStatus: platformProductEntitlements.subscriptionStatus,
        trialStartedAt: platformProductEntitlements.trialStartedAt,
      })
      .from(platformProductEntitlements)
      .where(eq(platformProductEntitlements.siteId, siteId))
      .limit(1);
    if (!entitlement) return null;
    const receipts = await db
      .select({ createdAt: githubReleaseReceipts.createdAt })
      .from(githubReleaseReceipts)
      .where(
        and(eq(githubReleaseReceipts.siteId, siteId), eq(githubReleaseReceipts.status, 'verified')),
      );
    return {
      ...entitlement,
      verifiedReceiptCreatedAts: receipts.map((receipt) => receipt.createdAt),
    };
  } catch (error: any) {
    translateSchemaDrift(error);
  }
}

// ── Arcops platform billing ─────────────────────────────────────────────

export async function platformBillingEntitlement(
  ctx: TenantScope,
  siteId: number,
): Promise<PlatformBillingEntitlementRow | null> {
  try {
    const [row] = await ctx.db
      .select({
        stripeSubscriptionId: platformProductEntitlements.stripeSubscriptionId,
        stripePriceId: platformProductEntitlements.stripePriceId,
        subscriptionStatus: platformProductEntitlements.subscriptionStatus,
        currentPeriodStart: platformProductEntitlements.currentPeriodStart,
        currentPeriodEnd: platformProductEntitlements.currentPeriodEnd,
        trialUsedAt: platformProductEntitlements.trialUsedAt,
        trialStartedAt: platformProductEntitlements.trialStartedAt,
        trialEndsAt: platformProductEntitlements.trialEndsAt,
        cancelAtPeriodEnd: platformProductEntitlements.cancelAtPeriodEnd,
        pastDueAt: platformProductEntitlements.pastDueAt,
        graceUntil: platformProductEntitlements.graceUntil,
      })
      .from(platformProductEntitlements)
      .where(
        and(
          eq(platformProductEntitlements.orgId, ctx.orgId),
          eq(platformProductEntitlements.siteId, siteId),
        ),
      )
      .limit(1);
    return row ?? null;
  } catch (error: any) {
    translateSchemaDrift(error);
  }
}

export async function platformActiveAccessGrant(
  ctx: TenantScope,
  siteId: number,
  now: Date = new Date(),
): Promise<PlatformAccessGrantRow | null> {
  try {
    const [row] = await ctx.db
      .select({
        grantUid: platformProductAccessGrants.grantUid,
        kind: platformProductAccessGrants.kind,
        startsAt: platformProductAccessGrants.startsAt,
        expiresAt: platformProductAccessGrants.expiresAt,
      })
      .from(platformProductAccessGrants)
      .where(
        and(
          eq(platformProductAccessGrants.orgId, ctx.orgId),
          eq(platformProductAccessGrants.siteId, siteId),
          isNull(platformProductAccessGrants.revokedAt),
          lte(platformProductAccessGrants.startsAt, now),
          gt(platformProductAccessGrants.expiresAt, now),
        ),
      )
      .limit(1);
    if (!row) return null;
    if (row.kind !== 'internal' && row.kind !== 'complimentary') {
      throw new TenantError(500, 'platform_access_grant_invalid', 'Access grant is invalid.');
    }
    return { ...row, kind: row.kind };
  } catch (error: any) {
    translateSchemaDrift(error);
  }
}

export async function createPlatformCheckout(
  ctx: TenantScope,
  siteId: number,
  billingEmail: string,
  provider: PlatformCheckoutProvider,
): Promise<{ id: string; url: string; expiresAt: Date; reused: boolean }> {
  try {
    return await ctx.db.transaction(async (tx) => {
      // Stripe calls intentionally remain under one per-Product transaction
      // lock. Checkout is low-volume; this prevents two tabs from creating
      // separate payable subscriptions, while provider idempotency covers a
      // database commit retry.
      await tx.execute(sql`
        SELECT pg_advisory_xact_lock(hashtext(${`arcops-platform-checkout:${siteId}`}))
      `);
      const [site] = await tx
        .select({ id: sites.id, orgId: sites.orgId, workspaceSlug: organization.slug })
        .from(sites)
        .innerJoin(organization, eq(organization.id, sites.orgId))
        .where(and(eq(sites.id, siteId), eq(sites.orgId, ctx.orgId)))
        .limit(1);
      if (!site) throw new TenantError(404, 'site_not_found', 'Site not found.');

      const [existing] = await tx
        .select()
        .from(platformProductEntitlements)
        .where(
          and(
            eq(platformProductEntitlements.orgId, ctx.orgId),
            eq(platformProductEntitlements.siteId, siteId),
          ),
        )
        .limit(1);
      if (
        existing?.stripeSubscriptionId &&
        !['canceled', 'incomplete_expired'].includes(existing.subscriptionStatus)
      ) {
        throw new TenantError(
          409,
          'billing_subscription_exists',
          'This Product already has a subscription.',
        );
      }
      if (existing?.pendingCheckoutSessionId) {
        const pending = await provider.retrievePendingSession(existing.pendingCheckoutSessionId);
        if (pending?.state === 'open') return { ...pending.session, reused: true };
        if (pending?.state === 'complete') {
          throw new TenantError(
            409,
            'billing_checkout_confirmation_pending',
            'The completed Checkout is waiting for Stripe confirmation.',
          );
        }
      }

      let [customer] = await tx
        .select()
        .from(platformBillingCustomers)
        .where(eq(platformBillingCustomers.orgId, ctx.orgId))
        .limit(1);
      if (!customer) {
        const created = await provider.createCustomer();
        [customer] = await tx
          .insert(platformBillingCustomers)
          .values({
            orgId: ctx.orgId,
            stripeCustomerId: created.id,
            billingEmail,
          })
          .onConflictDoUpdate({
            target: platformBillingCustomers.orgId,
            set: {
              stripeCustomerId: created.id,
              billingEmail,
              updatedAt: new Date(),
            },
          })
          .returning();
      }

      if (provider.stampAttribution) {
        await provider.stampAttribution(customer.stripeCustomerId);
      }

      const checkoutAttempt = (existing?.checkoutAttempt ?? 0) + 1;
      await tx
        .insert(platformProductEntitlements)
        .values({
          siteId,
          orgId: ctx.orgId,
          stripeCustomerId: customer.stripeCustomerId,
          checkoutAttempt,
        })
        .onConflictDoUpdate({
          target: platformProductEntitlements.siteId,
          set: {
            orgId: ctx.orgId,
            stripeCustomerId: customer.stripeCustomerId,
            checkoutAttempt,
            updatedAt: new Date(),
          },
        });

      const session = await provider.createSession({
        siteId: site.id,
        orgId: site.orgId,
        workspaceSlug: site.workspaceSlug,
        customerId: customer.stripeCustomerId,
        checkoutAttempt,
        trialEligible: !existing?.trialUsedAt,
      });
      await tx
        .update(platformProductEntitlements)
        .set({
          pendingCheckoutSessionId: session.id,
          pendingCheckoutExpiresAt: session.expiresAt,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(platformProductEntitlements.orgId, ctx.orgId),
            eq(platformProductEntitlements.siteId, siteId),
          ),
        );
      return { ...session, reused: false };
    });
  } catch (error: any) {
    translateSchemaDrift(error);
  }
}

export async function platformBillingPortalContext(
  ctx: TenantScope,
  siteId: number,
): Promise<{
  customerId: string;
  subscriptionId: string | null;
  workspaceSlug: string;
} | null> {
  try {
    const [row] = await ctx.db
      .select({
        customerId: platformBillingCustomers.stripeCustomerId,
        subscriptionId: platformProductEntitlements.stripeSubscriptionId,
        workspaceSlug: organization.slug,
      })
      .from(platformProductEntitlements)
      .innerJoin(
        platformBillingCustomers,
        eq(platformBillingCustomers.orgId, platformProductEntitlements.orgId),
      )
      .innerJoin(organization, eq(organization.id, platformProductEntitlements.orgId))
      .where(
        and(
          eq(platformProductEntitlements.orgId, ctx.orgId),
          eq(platformProductEntitlements.siteId, siteId),
        ),
      )
      .limit(1);
    if (row) return row;

    if (siteId > 0) {
      const [siteInOrg] = await ctx.db
        .select({ id: sites.id })
        .from(sites)
        .where(and(eq(sites.id, siteId), eq(sites.orgId, ctx.orgId)))
        .limit(1);
      if (!siteInOrg) return null;
    }

    const [orgFallback] = await ctx.db
      .select({
        customerId: platformBillingCustomers.stripeCustomerId,
        workspaceSlug: organization.slug,
      })
      .from(platformBillingCustomers)
      .innerJoin(organization, eq(organization.id, platformBillingCustomers.orgId))
      .where(eq(platformBillingCustomers.orgId, ctx.orgId))
      .limit(1);
    if (!orgFallback) return null;

    const [orgSub] = await ctx.db
      .select({ subscriptionId: platformProductEntitlements.stripeSubscriptionId })
      .from(platformProductEntitlements)
      .where(
        and(
          eq(platformProductEntitlements.orgId, ctx.orgId),
          sql`${platformProductEntitlements.stripeSubscriptionId} IS NOT NULL`,
        ),
      )
      .limit(1);
    return {
      customerId: orgFallback.customerId,
      subscriptionId: orgSub?.subscriptionId ?? null,
      workspaceSlug: orgFallback.workspaceSlug,
    };
  } catch (error: any) {
    translateSchemaDrift(error);
  }
}

export async function platformPaymentFailedNotificationContext(
  ctx: TenantScope,
  siteId: number,
): Promise<{
  billingEmail: string | null;
  workspaceSlug: string;
  siteName: string;
} | null> {
  try {
    const [row] = await ctx.db
      .select({
        billingEmail: platformBillingCustomers.billingEmail,
        workspaceSlug: organization.slug,
        siteName: sites.name,
      })
      .from(platformProductEntitlements)
      .innerJoin(organization, eq(organization.id, platformProductEntitlements.orgId))
      .innerJoin(sites, eq(sites.id, platformProductEntitlements.siteId))
      .leftJoin(
        platformBillingCustomers,
        eq(platformBillingCustomers.orgId, platformProductEntitlements.orgId),
      )
      .where(
        and(
          eq(platformProductEntitlements.orgId, ctx.orgId),
          eq(platformProductEntitlements.siteId, siteId),
        ),
      )
      .limit(1);
    return row ?? null;
  } catch (error: any) {
    translateSchemaDrift(error);
  }
}

export type PlatformSubscriptionPersistenceResult = {
  /** True only on the transition into past_due; repeats and replays return false. */
  transitionedToPastDue: boolean;
  graceUntil: Date | null;
};

export async function persistPlatformSubscription(
  ctx: TenantScope,
  input: PlatformSubscriptionPersistenceInput,
): Promise<PlatformSubscriptionPersistenceResult> {
  let result: PlatformSubscriptionPersistenceResult = {
    transitionedToPastDue: false,
    graceUntil: null,
  };
  try {
    await ctx.db.transaction(async (tx) => {
      await tx.execute(sql`
        SELECT pg_advisory_xact_lock(hashtext(${`arcops-platform-subscription:${input.siteId}`}))
      `);
      const [site] = await tx
        .select({ orgId: sites.orgId })
        .from(sites)
        .where(and(eq(sites.id, input.siteId), eq(sites.orgId, ctx.orgId)))
        .limit(1);
      if (!site) {
        throw new TenantError(
          409,
          'billing_subscription_site_mismatch',
          'The subscription does not match this Product.',
        );
      }
      const [customer] = await tx
        .select({ stripeCustomerId: platformBillingCustomers.stripeCustomerId })
        .from(platformBillingCustomers)
        .where(eq(platformBillingCustomers.orgId, ctx.orgId))
        .limit(1);
      if (!customer || customer.stripeCustomerId !== input.stripeCustomerId) {
        throw new TenantError(
          409,
          'billing_subscription_customer_mismatch',
          'The subscription does not match this Workspace billing account.',
        );
      }
      const [existing] = await tx
        .select({
          stripeSubscriptionId: platformProductEntitlements.stripeSubscriptionId,
          subscriptionStatus: platformProductEntitlements.subscriptionStatus,
          trialUsedAt: platformProductEntitlements.trialUsedAt,
          trialStartedAt: platformProductEntitlements.trialStartedAt,
          trialEndsAt: platformProductEntitlements.trialEndsAt,
          pastDueAt: platformProductEntitlements.pastDueAt,
          graceUntil: platformProductEntitlements.graceUntil,
        })
        .from(platformProductEntitlements)
        .where(
          and(
            eq(platformProductEntitlements.orgId, ctx.orgId),
            eq(platformProductEntitlements.siteId, input.siteId),
          ),
        )
        .limit(1);
      if (
        existing?.stripeSubscriptionId &&
        existing.stripeSubscriptionId !== input.stripeSubscriptionId &&
        !['canceled', 'incomplete_expired'].includes(existing.subscriptionStatus)
      ) {
        throw new TenantError(
          409,
          'billing_product_already_subscribed',
          'This Product is already linked to another subscription.',
        );
      }

      const now = new Date();
      const isPastDue = input.subscriptionStatus === 'past_due';
      const pastDueAt = isPastDue ? (existing?.pastDueAt ?? now) : null;
      const graceUntil = isPastDue
        ? (existing?.graceUntil ?? new Date(pastDueAt!.getTime() + input.pastDueGraceMs))
        : null;
      const eventFields = input.event
        ? {
            lastStripeEventId: input.event.id,
            lastStripeEventCreatedAt: input.event.createdAt,
          }
        : {};
      await tx
        .insert(platformProductEntitlements)
        .values({
          siteId: input.siteId,
          orgId: ctx.orgId,
          stripeCustomerId: input.stripeCustomerId,
          stripeSubscriptionId: input.stripeSubscriptionId,
          stripePriceId: input.stripePriceId,
          subscriptionStatus: input.subscriptionStatus,
          currentPeriodStart: input.currentPeriodStart,
          currentPeriodEnd: input.currentPeriodEnd,
          trialUsedAt: now,
          trialStartedAt: input.trialStartedAt,
          trialEndsAt: input.trialEndsAt,
          cancelAtPeriodEnd: input.cancelAtPeriodEnd,
          pastDueAt,
          graceUntil,
          pendingCheckoutSessionId: null,
          pendingCheckoutExpiresAt: null,
          ...eventFields,
          lastReconciledAt: now,
        })
        .onConflictDoUpdate({
          target: platformProductEntitlements.siteId,
          set: {
            stripeCustomerId: input.stripeCustomerId,
            stripeSubscriptionId: input.stripeSubscriptionId,
            stripePriceId: input.stripePriceId,
            subscriptionStatus: input.subscriptionStatus,
            currentPeriodStart: input.currentPeriodStart,
            currentPeriodEnd: input.currentPeriodEnd,
            trialUsedAt: existing?.trialUsedAt ?? now,
            trialStartedAt: input.trialStartedAt ?? existing?.trialStartedAt ?? null,
            trialEndsAt: input.trialEndsAt ?? existing?.trialEndsAt ?? null,
            cancelAtPeriodEnd: input.cancelAtPeriodEnd,
            pastDueAt,
            graceUntil,
            pendingCheckoutSessionId: null,
            pendingCheckoutExpiresAt: null,
            ...eventFields,
            lastReconciledAt: now,
            updatedAt: now,
          },
        });
      if (isPastDue && existing?.subscriptionStatus !== 'past_due') {
        result = { transitionedToPastDue: true, graceUntil };
        await emitEventWithDb(
          {
            orgId: ctx.orgId,
            siteId: input.siteId,
            type: 'billing.payment.failed',
            data: {
              plan_code: input.planCode,
              subscription_status: input.subscriptionStatus,
              grace_until: graceUntil?.toISOString() ?? null,
            },
          },
          tx,
        );
      }
      if (input.planTier) {
        const isEntitledStatus = ['trialing', 'active', 'past_due'].includes(
          input.subscriptionStatus,
        );
        const isTerminalEndedStatus = ['canceled', 'incomplete_expired', 'unpaid'].includes(
          input.subscriptionStatus,
        );
        if (isEntitledStatus || isTerminalEndedStatus) {
          let nextOrgPlanTier: 'free_trial' | 'starter' | 'pro' | null = isEntitledStatus
            ? input.planTier
            : null;
          if (!nextOrgPlanTier && isTerminalEndedStatus) {
            const activeOthers = await tx
              .select({ siteId: platformProductEntitlements.siteId })
              .from(platformProductEntitlements)
              .where(
                and(
                  eq(platformProductEntitlements.orgId, ctx.orgId),
                  sql`${platformProductEntitlements.siteId} <> ${input.siteId}`,
                  sql`${platformProductEntitlements.subscriptionStatus} IN ('trialing', 'active', 'past_due')`,
                ),
              )
              .limit(1);
            if (activeOthers.length === 0) {
              nextOrgPlanTier = 'free_trial';
              await tx.execute(sql`
                UPDATE mika_routines
                SET
                  enabled = false,
                  next_run_at = NULL,
                  last_run_status = 'plan_suspended',
                  updated_at = NOW()
                WHERE org_id = ${ctx.orgId}
                  AND enabled = true
                  AND routine_uid NOT LIKE 'mroutine_morning_%'
              `);
            }
          }
          if (nextOrgPlanTier) {
            await tx.execute(sql`
              SELECT pg_advisory_xact_lock(hashtext(${`arcops-workspace-topup:${ctx.orgId}`}))
            `);
            const [orgRow] = await tx
              .select({ metadata: organization.metadata })
              .from(organization)
              .where(eq(organization.id, ctx.orgId))
              .for('update')
              .limit(1);
            if (orgRow) {
              let rawMeta: Record<string, unknown> = {};
              if (orgRow.metadata && typeof orgRow.metadata === 'string') {
                try {
                  const candidate = JSON.parse(orgRow.metadata);
                  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
                    rawMeta = candidate as Record<string, unknown>;
                  }
                } catch {
                  rawMeta = {};
                }
              }
              const prevBilling =
                rawMeta._arcops_billing && typeof rawMeta._arcops_billing === 'object'
                  ? (rawMeta._arcops_billing as Record<string, unknown>)
                  : {};
              const nextBilling: Record<string, unknown> = {
                ...prevBilling,
                planTier: nextOrgPlanTier,
                subscriptionAmountCents:
                  nextOrgPlanTier === 'free_trial'
                    ? null
                    : typeof input.subscriptionAmountCents === 'number' &&
                        Number.isInteger(input.subscriptionAmountCents) &&
                        input.subscriptionAmountCents > 0
                      ? input.subscriptionAmountCents
                      : (prevBilling.subscriptionAmountCents ?? null),
              };
              const grant = input.bundledCreditGrant;
              if (
                grant &&
                Number.isInteger(grant.amountCents) &&
                grant.amountCents > 0 &&
                grant.idempotencyKey
              ) {
                const appliedIds = Array.isArray(prevBilling.appliedTopupSessionIds)
                  ? prevBilling.appliedTopupSessionIds.filter(
                      (x): x is string => typeof x === 'string',
                    )
                  : [];
                if (!appliedIds.includes(grant.idempotencyKey)) {
                  const [reservedLedger] = await tx
                    .insert(platformBillingEvents)
                    .values({
                      stripeEventId: `topup_payment:${grant.idempotencyKey}`,
                      eventType: 'arcops.bundled_credits.applied',
                      eventCreatedAt: now,
                      livemode: Boolean(grant.livemode),
                      status: 'processed',
                      orgId: ctx.orgId,
                      siteId: input.siteId,
                      stripeSubscriptionId: input.stripeSubscriptionId,
                      payloadJson: {
                        idempotencyKey: grant.idempotencyKey,
                        amountCents: grant.amountCents,
                      },
                      receivedAt: now,
                      processedAt: now,
                    })
                    .onConflictDoNothing({ target: platformBillingEvents.stripeEventId })
                    .returning({ id: platformBillingEvents.id });
                  if (reservedLedger) {
                    const prevCredits =
                      typeof prevBilling.creditsBalanceCents === 'number' &&
                      Number.isFinite(prevBilling.creditsBalanceCents)
                        ? Math.max(0, Math.round(prevBilling.creditsBalanceCents))
                        : 0;
                    nextBilling.creditsBalanceCents = prevCredits + grant.amountCents;
                    nextBilling.appliedTopupSessionIds = [
                      ...appliedIds.slice(-99),
                      grant.idempotencyKey,
                    ];
                  }
                }
              }
              const nextMetadata = JSON.stringify({
                ...rawMeta,
                _arcops_billing: nextBilling,
              });
              await tx
                .update(organization)
                .set({ metadata: nextMetadata })
                .where(eq(organization.id, ctx.orgId));
            }
          }
        }
      }
      if (input.event) {
        await tx
          .update(platformBillingEvents)
          .set({
            status: 'processed',
            orgId: ctx.orgId,
            siteId: input.siteId,
            stripeSubscriptionId: input.stripeSubscriptionId,
            errorCode: null,
            processedAt: now,
          })
          .where(eq(platformBillingEvents.stripeEventId, input.event.id));
      }
    });
  } catch (error: any) {
    translateSchemaDrift(error);
  }
  return result;
}
