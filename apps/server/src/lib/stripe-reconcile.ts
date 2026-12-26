import Stripe from 'stripe';
import { db } from './db';
import {
  auditEvents,
  sites,
  stripeAccountClaimGenerations,
  stripeAccountMappings,
  stripeAccountOwnership,
  stripeProviderConnections,
  stripeSiteBindings,
  stripeSubscriptions,
} from '@/db/schema';
import { and, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { DBOrTx } from '@/db/types';
import {
  revalidateStripeRuntimeRoute,
  resolveStripeRuntimeRoute,
  resolveStripeRuntimeRoutesForSite,
  stripeApiKeyForSite,
  stripeIntegrationV2Enabled,
  stripeLegacySiteRouteAllowed,
} from './stripe-control-plane';
import type { StripeRuntimeRoute } from './stripe-control-plane';
import {
  upsertCustomer,
  upsertInvoice,
  upsertCharge,
  upsertRefund,
  upsertDisputeFromSnapshot,
  detachSubscriptionRow,
  syncSubscriptionOrDetach,
  warmChargeInvoiceTags,
  warmChargeLinkedTags,
  warmInvoicePaymentIntentTags,
  type StripeAppRunTracking,
} from './stripe-router';
import { resolveSiteStripeContext, type SiteStripeContext } from './stripe-app-isolation';

// Hourly incremental reconcile. Pulls each object stream for windows of
// [last_reconciled_at - 5min, now] so late-arriving webhooks or missed
// deliveries converge without rewriting quiescent history. Upserts are
// idempotent keyed by Stripe ID — re-running is a no-op.
//
// Runs in dependency order (customers → subscriptions → invoices → charges
// → refunds) so classification has the best chance of seeing parents on
// the first pass. Out-of-order arrivals are still tolerated — the router
// handlers refresh classification when parent events land late.

const OVERLAP_SECONDS = 5 * 60;

// The incremental window above only sees subscriptions *created* in it, so a
// cancellation of an older subscription converges only through its webhook.
// If that webhook is missed, or the site is re-bound to another Stripe account
// (the old account's events stop arriving), the row stays `active` forever and
// inflates MRR (arcops-server#480). Open rows are therefore re-read by id,
// at most once per REFRESH_AFTER_MS each, and rows the bound account no longer
// has are marked `detached` so they leave every MRR/active count. Detached rows
// stay on the same 6h recheck, so a later re-bind to their account revives them.
export const OPEN_SUBSCRIPTION_STATUSES = [
  'active',
  'past_due',
  'trialing',
  'unpaid',
  'incomplete',
  'paused',
] as const;
const REFRESH_AFTER_MS = 6 * 60 * 60 * 1000;

export const STRIPE_CREDENTIAL_CHANGE_AUDIT_ACTIONS = [
  'site.stripe_key_set',
  'site.stripe_key_cleared',
  'stripe.binding_rotated',
  'stripe.binding_created',
  'stripe.binding_disconnected',
  'stripe.claim_intent_executed',
] as const;

export type SubscriptionRefreshPlan = {
  bypassFreshnessThrottle: boolean;
  sinceUnix: number | null;
  staleBefore: Date;
};

/**
 * Decides whether open/detached subscription rechecks must ignore the 6-hour
 * freshness throttle (and reset the incremental list cursor) because the site
 * has never completed a reconcile or its Stripe key/binding changed since the
 * last reconcile.
 */
export function resolveOpenSubscriptionRefreshPlan(input: {
  stripeLastReconciledAt: Date | null;
  bindingOrKeyChangedAt: Date | null;
  now?: Date;
  forceRefreshOpen?: boolean;
}): SubscriptionRefreshPlan {
  const now = input.now ?? new Date();
  const lastUnix = dateToUnix(input.stripeLastReconciledAt);
  const changedSinceLastReconcile = Boolean(
    input.bindingOrKeyChangedAt &&
    (!input.stripeLastReconciledAt ||
      input.bindingOrKeyChangedAt.getTime() > input.stripeLastReconciledAt.getTime()),
  );
  const bypassFreshnessThrottle = Boolean(
    input.forceRefreshOpen || !input.stripeLastReconciledAt || changedSinceLastReconcile,
  );
  return {
    bypassFreshnessThrottle,
    sinceUnix: changedSinceLastReconcile || !lastUnix ? null : lastUnix - OVERLAP_SECONDS,
    staleBefore: new Date(now.getTime() - REFRESH_AFTER_MS),
  };
}

/**
 * Marks stale open subscriptions `detached` when a site no longer has an
 * active Stripe key or binding, leaving `canceled`, `incomplete_expired`, and
 * already-`detached` rows untouched. Locks the site row and re-verifies inside
 * the transaction so a concurrent Stripe connect/binding cannot be detached.
 */
export async function retireUnboundSiteSubscriptions(
  conn: typeof db,
  siteId: number,
  options?: {
    v2Enabled?: boolean;
    isLegacyRouteAllowed?: typeof stripeLegacySiteRouteAllowed;
    isUnboundInTx?: (
      tx: DBOrTx,
      lockedSite: {
        id: number;
        stripe_secret_key: string | null;
        stripe_webhook_secret: string | null;
      },
    ) => Promise<boolean>;
  },
): Promise<number> {
  return conn.transaction(async (tx) => {
    const [lockedSite] = (await tx.execute(
      sql`SELECT id, stripe_secret_key, stripe_webhook_secret FROM sites WHERE id = ${siteId} FOR UPDATE`,
    )) as unknown as Array<{
      id: number;
      stripe_secret_key: string | null;
      stripe_webhook_secret: string | null;
    }>;
    if (!lockedSite) return 0;

    let stillUnbound: boolean;
    if (options?.isUnboundInTx) {
      stillUnbound = await options.isUnboundInTx(tx, lockedSite);
    } else if (options?.v2Enabled ?? stripeIntegrationV2Enabled()) {
      const [activeBinding] = await tx
        .select({ id: stripeSiteBindings.id })
        .from(stripeSiteBindings)
        .where(and(eq(stripeSiteBindings.siteId, siteId), eq(stripeSiteBindings.status, 'active')))
        .limit(1);
      if (activeBinding) {
        stillUnbound = false;
      } else if (lockedSite.stripe_secret_key && lockedSite.stripe_webhook_secret) {
        const [activeLegacy] = await tx
          .select({ id: stripeAccountMappings.id })
          .from(stripeAccountMappings)
          .innerJoin(
            stripeAccountOwnership,
            and(
              eq(stripeAccountOwnership.id, stripeAccountMappings.ownershipId),
              eq(stripeAccountOwnership.status, 'claimed'),
              eq(stripeAccountOwnership.currentClaimVersion, stripeAccountMappings.claimVersion),
            ),
          )
          .innerJoin(
            stripeAccountClaimGenerations,
            and(
              eq(stripeAccountClaimGenerations.ownershipId, stripeAccountMappings.ownershipId),
              eq(stripeAccountClaimGenerations.claimVersion, stripeAccountMappings.claimVersion),
              eq(stripeAccountClaimGenerations.activeSiteId, siteId),
              eq(stripeAccountClaimGenerations.status, 'active'),
            ),
          )
          .where(
            and(
              eq(stripeAccountMappings.siteId, siteId),
              eq(stripeAccountMappings.sourceKind, 'legacy'),
              eq(stripeAccountMappings.sourceUid, `legacy-site-${siteId}`),
              eq(stripeAccountMappings.status, 'active'),
            ),
          )
          .limit(1);
        stillUnbound = !activeLegacy;
      } else {
        stillUnbound = true;
      }
    } else {
      stillUnbound =
        !lockedSite.stripe_secret_key ||
        !(await (options?.isLegacyRouteAllowed ?? stripeLegacySiteRouteAllowed)(siteId));
    }

    if (!stillUnbound) return 0;

    const rows = await tx
      .update(stripeSubscriptions)
      .set({ status: 'detached', updatedAt: sql`now()` })
      .where(
        and(
          eq(stripeSubscriptions.siteId, siteId),
          inArray(stripeSubscriptions.status, [...OPEN_SUBSCRIPTION_STATUSES]),
        ),
      )
      .returning({ id: stripeSubscriptions.id });
    return rows.length;
  });
}

export type OpenSubscriptionRefreshDeps = {
  listStale: () => Promise<string[]>;
  retrieve: (subscriptionId: string) => Promise<Stripe.Subscription>;
  save: (sub: Stripe.Subscription) => Promise<void>;
  markDetached: (subscriptionId: string) => Promise<void>;
};

/** Re-reads stale open subscriptions; returns how many were refreshed or detached. */
export async function refreshOpenSubscriptions(deps: OpenSubscriptionRefreshDeps): Promise<number> {
  let count = 0;
  for (const id of await deps.listStale()) {
    let sub: Stripe.Subscription;
    try {
      sub = await deps.retrieve(id);
    } catch (err: any) {
      if (err?.code === 'resource_missing' || err?.statusCode === 404) {
        await deps.markDetached(id);
        count++;
        continue;
      }
      throw err;
    }
    await deps.save(sub);
    count++;
  }
  return count;
}
const PAGE_LIMIT = 100;

interface ReconcileResult {
  site_id: number;
  pulled: {
    customers: number;
    subscriptions: number;
    invoices: number;
    charges: number;
    refunds: number;
    disputes: number;
  };
  retired_subscriptions?: number;
  error?: string;
}

function dateToUnix(d: Date | null): number | null {
  if (!d) return null;
  return Math.floor(d.getTime() / 1000);
}

async function latestCredentialOrBindingChangeAt(
  conn: typeof db,
  siteId: number,
  runtimeRoutes: StripeRuntimeRoute[],
): Promise<Date | null> {
  const timestamps: Date[] = [];
  const [auditRow] = await conn
    .select({
      occurredAt: auditEvents.occurredAt,
      createdAt: auditEvents.createdAt,
    })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.siteId, siteId),
        inArray(auditEvents.action, [...STRIPE_CREDENTIAL_CHANGE_AUDIT_ACTIONS]),
      ),
    )
    .orderBy(desc(auditEvents.id))
    .limit(1);
  if (auditRow) {
    timestamps.push(auditRow.occurredAt, auditRow.createdAt);
  }
  const bindingIds = runtimeRoutes.map((r) => r.bindingId).filter((id) => id > 0);
  if (bindingIds.length > 0) {
    const bindingRows = await conn
      .select({
        bindingUpdatedAt: stripeSiteBindings.updatedAt,
        connectionUpdatedAt: stripeProviderConnections.updatedAt,
      })
      .from(stripeSiteBindings)
      .innerJoin(
        stripeProviderConnections,
        eq(stripeProviderConnections.id, stripeSiteBindings.connectionId),
      )
      .where(inArray(stripeSiteBindings.id, bindingIds));
    for (const bindingRow of bindingRows) {
      timestamps.push(bindingRow.bindingUpdatedAt, bindingRow.connectionUpdatedAt);
    }
  }
  if (timestamps.length === 0) return null;
  return new Date(Math.max(...timestamps.map((d) => d.getTime())));
}

async function pullStream<T>(
  conn: typeof db,
  list: (
    params: Stripe.PaginationParams & { created?: Stripe.RangeQueryParam; limit: number },
  ) => Stripe.ApiListPromise<T>,
  sinceUnix: number | null,
  handler: (tx: DBOrTx, item: T) => Promise<unknown>,
  runtimeRoute: StripeRuntimeRoute | null,
  beforeItemTx?: (item: T) => Promise<void>,
  options?: { lockProductIdentity?: boolean },
): Promise<number> {
  let count = 0;
  const params: any = { limit: PAGE_LIMIT };
  if (sinceUnix) params.created = { gte: sinceUnix };
  for await (const item of list(params)) {
    if (beforeItemTx) await beforeItemTx(item);
    let applied = true;
    await conn.transaction(async (tx) => {
      if (
        runtimeRoute &&
        !(await revalidateStripeRuntimeRoute(tx, runtimeRoute, {
          lockProductIdentity: Boolean(options?.lockProductIdentity),
        }))
      ) {
        throw new Error('stripe_binding_generation_retired');
      }
      const res = await handler(tx, item);
      if (
        res &&
        typeof res === 'object' &&
        'applied' in res &&
        (res as { applied: unknown }).applied === false
      ) {
        applied = false;
      }
    });
    if (applied) count++;
  }
  return count;
}

export type ReconcileSiteOptions = {
  siteStripeContext?: SiteStripeContext | null;
  forceRefreshOpen?: boolean;
  bindingChangedAt?: Date | null;
  createStripe?: (apiKey: string) => Stripe;
  db?: typeof db;
  isV2Enabled?: () => boolean;
  resolveRuntimeRoute?: typeof resolveStripeRuntimeRoute;
  resolveRuntimeRoutes?: typeof resolveStripeRuntimeRoutesForSite;
  getApiKey?: typeof stripeApiKeyForSite;
  isLegacyRouteAllowed?: typeof stripeLegacySiteRouteAllowed;
};

type ReconcileTarget = {
  runtimeRoute: StripeRuntimeRoute | null;
  apiKey: string;
};

export async function reconcileSite(
  siteRow: {
    id: number;
    stripeSecretKey: string | null;
    stripeSecretKeyCiphertextKeyId?: string | null;
    stripeSecretKeyCredentialVersion?: number;
    stripeLastReconciledAt: Date | null;
  },
  options?: ReconcileSiteOptions,
): Promise<ReconcileResult> {
  const conn = options?.db ?? db;
  const v2Enabled = (options?.isV2Enabled ?? stripeIntegrationV2Enabled)();

  const targets: ReconcileTarget[] = [];
  if (v2Enabled) {
    let runtimeRoutes: StripeRuntimeRoute[] = [];
    if (options?.resolveRuntimeRoutes) {
      runtimeRoutes = await options.resolveRuntimeRoutes(siteRow.id);
    } else if (options?.resolveRuntimeRoute) {
      const single = await options.resolveRuntimeRoute(siteRow.id);
      if (single) runtimeRoutes = [single];
    } else {
      runtimeRoutes = await resolveStripeRuntimeRoutesForSite(siteRow.id);
    }
    if (runtimeRoutes.length === 0) {
      const retiredSubscriptions = await retireUnboundSiteSubscriptions(conn, siteRow.id, {
        v2Enabled,
        isLegacyRouteAllowed: options?.isLegacyRouteAllowed,
      });
      return {
        site_id: siteRow.id,
        pulled: {
          customers: 0,
          subscriptions: 0,
          invoices: 0,
          charges: 0,
          refunds: 0,
          disputes: 0,
        },
        retired_subscriptions: retiredSubscriptions,
      };
    }
    for (const route of runtimeRoutes) {
      targets.push({ runtimeRoute: route, apiKey: route.apiKey });
    }
  } else {
    const apiKey = await (options?.getApiKey ?? stripeApiKeyForSite)(
      siteRow.id,
      siteRow.stripeSecretKey,
      siteRow.stripeSecretKeyCiphertextKeyId,
    );
    if (!apiKey) {
      const unbound =
        !siteRow.stripeSecretKey ||
        !(await (options?.isLegacyRouteAllowed ?? stripeLegacySiteRouteAllowed)(siteRow.id));
      if (unbound) {
        const retiredSubscriptions = await retireUnboundSiteSubscriptions(conn, siteRow.id, {
          v2Enabled,
          isLegacyRouteAllowed: options?.isLegacyRouteAllowed,
        });
        return {
          site_id: siteRow.id,
          pulled: {
            customers: 0,
            subscriptions: 0,
            invoices: 0,
            charges: 0,
            refunds: 0,
            disputes: 0,
          },
          retired_subscriptions: retiredSubscriptions,
        };
      }
      return {
        site_id: siteRow.id,
        pulled: {
          customers: 0,
          subscriptions: 0,
          invoices: 0,
          charges: 0,
          refunds: 0,
          disputes: 0,
        },
        error: 'missing or undecryptable api key',
      };
    }
    targets.push({ runtimeRoute: null, apiKey });
  }

  const activeRoutes = targets
    .map((target) => target.runtimeRoute)
    .filter((route): route is StripeRuntimeRoute => route !== null);

  const bindingChangedAt =
    options?.bindingChangedAt !== undefined
      ? options.bindingChangedAt
      : await latestCredentialOrBindingChangeAt(conn, siteRow.id, activeRoutes);
  const refreshPlan = resolveOpenSubscriptionRefreshPlan({
    stripeLastReconciledAt: siteRow.stripeLastReconciledAt,
    bindingOrKeyChangedAt: bindingChangedAt,
    forceRefreshOpen: options?.forceRefreshOpen,
  });
  const sinceUnix = refreshPlan.sinceUnix;

  const pulled = {
    customers: 0,
    subscriptions: 0,
    invoices: 0,
    charges: 0,
    refunds: 0,
    disputes: 0,
  };

  const nullOwnershipMissingByRoute = new Map<string, Set<number>>();
  const nullOwnershipFoundSubs = new Set<string>();
  const nullOwnershipSnapshotMs = new Map<string, number>();
  let firstTargetError: unknown = null;

  try {
    for (const { runtimeRoute, apiKey } of targets) {
      try {
        const routeSiteStripeContext =
          options?.siteStripeContext !== undefined
            ? options.siteStripeContext
            : await resolveSiteStripeContext(conn, siteRow.id, { targetApiKey: apiKey });
        const stripe = options?.createStripe ? options.createStripe(apiKey) : new Stripe(apiKey);
        const runTracking: StripeAppRunTracking = {
          rejectedInvoiceIds: new Set(),
          rejectedPaymentIntentIds: new Set(),
          rejectedChargeIds: new Set(),
          piAppTagCache: new Map(),
          chargeInvoiceAppTagCache: new Map(),
          chargeAppTagCache: new Map(),
        };
        const routerOpts = {
          siteStripeContext: routeSiteStripeContext,
          runTracking,
          ownershipId: runtimeRoute?.ownershipId ?? null,
        };

        pulled.customers += await pullStream<Stripe.Customer>(
          conn,
          (p) => stripe.customers.list(p),
          sinceUnix,
          (tx, c) => upsertCustomer(tx, siteRow.id, c, null, routerOpts),
          runtimeRoute,
          undefined,
          { lockProductIdentity: true },
        );
        const seenSubscriptionIds = new Set<string>();
        pulled.subscriptions += await pullStream<Stripe.Subscription>(
          conn,
          (p) => stripe.subscriptions.list({ ...p, status: 'all' }),
          sinceUnix,
          async (tx, s) => {
            seenSubscriptionIds.add(s.id);
            nullOwnershipFoundSubs.add(s.id);
            return syncSubscriptionOrDetach(tx, siteRow.id, s, null, {
              ...routerOpts,
              onlyIfNotDetached: true,
            });
          },
          runtimeRoute,
        );
        // A row is refreshed only if nothing (a webhook, or the pull above) has
        // written it since it was selected as stale. The check runs under a row
        // lock in the same transaction as the write, so a newer webhook update is
        // never overwritten by an older retrieved snapshot. When the site's Stripe
        // key/binding changed since the last reconcile (or none has completed yet),
        // bypass the 6h window and compare against the snapshotted `updated_at` so
        // `<6h`-fresh rows from a prior account still detach immediately while
        // concurrent webhooks after selection remain protected.
        const seenUpdatedAtBefore = new Map<string, number>();
        const rowOwnershipById = new Map<string, number | null | undefined>();
        const stillStale = async (tx: DBOrTx, id: string) => {
          const [row] = (await tx.execute(
            sql`SELECT updated_at, ownership_id FROM stripe_subscriptions WHERE site_id = ${siteRow.id} AND stripe_subscription_id = ${id} FOR UPDATE`,
          )) as unknown as Array<{ updated_at: Date | string; ownership_id?: number | null }>;
          if (!row) return false;
          if (runtimeRoute == null && row.ownership_id != null) return false;
          const currentUpdatedMs = new Date(row.updated_at).getTime();
          if (refreshPlan.bypassFreshnessThrottle) {
            const snapshotMs = seenUpdatedAtBefore.get(id);
            return snapshotMs !== undefined && currentUpdatedMs <= snapshotMs;
          }
          return currentUpdatedMs < refreshPlan.staleBefore.getTime();
        };
        const inRoute = async (fn: (tx: DBOrTx) => Promise<unknown>) =>
          conn.transaction(async (tx) => {
            if (runtimeRoute && !(await revalidateStripeRuntimeRoute(tx, runtimeRoute))) {
              throw new Error('stripe_binding_generation_retired');
            }
            await fn(tx);
          });
        pulled.subscriptions += await refreshOpenSubscriptions({
          listStale: async () => {
            const conditions = [
              sql`${stripeSubscriptions.siteId} = ${siteRow.id}`,
              // `detached` rows are rechecked too, so re-binding a site to an account
              // it used before restores their real status.
              inArray(stripeSubscriptions.status, [...OPEN_SUBSCRIPTION_STATUSES, 'detached']),
            ];
            if (runtimeRoute?.ownershipId != null) {
              // Only recheck subscriptions belonging to this ownership_id (or un-scoped
              // legacy rows) so reconciling Account A never detaches Account B's subs.
              conditions.push(
                or(
                  eq(stripeSubscriptions.ownershipId, runtimeRoute.ownershipId),
                  isNull(stripeSubscriptions.ownershipId),
                )!,
              );
            } else {
              // Legacy path must only inspect unscoped rows so rolling back V2 cannot detach
              // active managed subscriptions owned by secondary bindings.
              conditions.push(isNull(stripeSubscriptions.ownershipId));
            }
            if (!refreshPlan.bypassFreshnessThrottle) {
              conditions.push(lt(stripeSubscriptions.updatedAt, refreshPlan.staleBefore));
            }
            const rows = await conn
              .select({
                id: stripeSubscriptions.stripeSubscriptionId,
                ownershipId: stripeSubscriptions.ownershipId,
                updatedAt: stripeSubscriptions.updatedAt,
              })
              .from(stripeSubscriptions)
              .where(and(...conditions));
            seenUpdatedAtBefore.clear();
            rowOwnershipById.clear();
            const staleIds: string[] = [];
            for (const r of rows) {
              // Filter list-stream hits in JS instead of SQL `NOT IN (...)` so
              // full-account pulls never hit Postgres's 65,535 bind-parameter cap.
              rowOwnershipById.set(r.id, r.ownershipId);
              if (r.ownershipId === null && !nullOwnershipSnapshotMs.has(r.id)) {
                nullOwnershipSnapshotMs.set(r.id, new Date(r.updatedAt).getTime());
              }
              if (seenSubscriptionIds.has(r.id)) continue;
              seenUpdatedAtBefore.set(r.id, new Date(r.updatedAt).getTime());
              staleIds.push(r.id);
            }
            return staleIds;
          },
          retrieve: (id) => stripe.subscriptions.retrieve(id),
          save: (sub) => {
            nullOwnershipFoundSubs.add(sub.id);
            return inRoute(async (tx) => {
              if (await stillStale(tx, sub.id)) {
                await syncSubscriptionOrDetach(tx, siteRow.id, sub, null, routerOpts);
              }
            });
          },
          markDetached: async (id) => {
            if (runtimeRoute?.ownershipId != null && rowOwnershipById.get(id) === null) {
              let missingRoutes = nullOwnershipMissingByRoute.get(id);
              if (!missingRoutes) {
                missingRoutes = new Set<number>();
                nullOwnershipMissingByRoute.set(id, missingRoutes);
              }
              missingRoutes.add(runtimeRoute.ownershipId);
              return;
            }
            await inRoute(async (tx) => {
              if (!runtimeRoute) {
                const [activeBindingRow] = (await tx.execute(
                  sql`SELECT COUNT(*)::int AS active_count
                      FROM stripe_site_bindings
                      WHERE site_id = ${siteRow.id} AND status = 'active'`,
                )) as unknown as Array<{ active_count?: number }>;
                if (Number(activeBindingRow?.active_count ?? 0) > 0) {
                  throw new Error('stripe_credential_rotated');
                }
              }
              if (!(await stillStale(tx, id))) return;
              await detachSubscriptionRow(tx, siteRow.id, id);
            });
          },
        });
        // Expand `payments` so upsertInvoice can capture stripe_payment_intent_id
        // — Stripe's 2024-09+ API drops invoice.charge / invoice.payment_intent
        // and leaves the InvoicePayment list as the only remaining invoice↔PI link.
        pulled.invoices += await pullStream<Stripe.Invoice>(
          conn,
          (p) => stripe.invoices.list({ ...p, expand: ['data.payments'] }),
          sinceUnix,
          (tx, i) => upsertInvoice(tx, siteRow.id, i, null, undefined, routerOpts),
          runtimeRoute,
          !routeSiteStripeContext?.isPrimarySiteForAccount ||
            (routeSiteStripeContext?.sharedSiteIds.length ?? 0) > 1
            ? (item) => warmInvoicePaymentIntentTags([item], stripe, runTracking)
            : undefined,
        );
        // Expand the PaymentIntent so charge classification sees PI metadata
        // (e.g. `type=topup`). Without it, topup charges classify as `unclassified`.
        pulled.charges += await pullStream<Stripe.Charge>(
          conn,
          (p) => stripe.charges.list({ ...p, expand: ['data.payment_intent'] }),
          sinceUnix,
          (tx, c) => upsertCharge(tx, siteRow.id, c, null, routerOpts),
          runtimeRoute,
          routeSiteStripeContext &&
            (!routeSiteStripeContext.isPrimarySiteForAccount ||
              routeSiteStripeContext.sharedSiteIds.length > 1)
            ? (item) =>
                warmChargeInvoiceTags([item], conn, routeSiteStripeContext, stripe, runTracking)
            : undefined,
        );
        pulled.refunds += await pullStream<Stripe.Refund>(
          conn,
          (p) => stripe.refunds.list(p),
          sinceUnix,
          (tx, r) => upsertRefund(tx, siteRow.id, r, null, routerOpts),
          runtimeRoute,
          routeSiteStripeContext?.isPrimarySiteForAccount &&
            routeSiteStripeContext.sharedSiteIds.length > 1
            ? (item) =>
                warmChargeLinkedTags([item], conn, routeSiteStripeContext, stripe, runTracking)
            : undefined,
        );
        // Disputes otherwise only flow in through live webhooks — without this
        // pass, any missed webhook permanently skews net revenue.
        pulled.disputes += await pullStream<Stripe.Dispute>(
          conn,
          (p) => stripe.disputes.list(p),
          sinceUnix,
          (tx, d) => upsertDisputeFromSnapshot(tx, siteRow.id, d, null, routerOpts),
          runtimeRoute,
          routeSiteStripeContext?.isPrimarySiteForAccount &&
            routeSiteStripeContext.sharedSiteIds.length > 1
            ? (item) =>
                warmChargeLinkedTags([item], conn, routeSiteStripeContext, stripe, runTracking)
            : undefined,
        );
      } catch (routeErr) {
        if (firstTargetError === null) firstTargetError = routeErr;
        console.error('[stripe-reconcile] route reconcile failed', {
          siteId: siteRow.id,
          ownershipId: runtimeRoute?.ownershipId ?? null,
          error: routeErr instanceof Error ? routeErr.message : String(routeErr),
        });
      }
    }

    if (firstTargetError !== null) {
      throw firstTargetError;
    }

    await conn.transaction(async (tx) => {
      const [lockedSite] = (await tx.execute(
        sql`SELECT id, stripe_secret_key, stripe_webhook_secret, stripe_secret_key_credential_version FROM sites WHERE id = ${siteRow.id} FOR UPDATE`,
      )) as unknown as Array<{
        id: number;
        stripe_secret_key: string | null;
        stripe_webhook_secret: string | null;
        stripe_secret_key_credential_version: number | null;
      }>;
      if (!lockedSite) {
        throw new Error('stripe_reconcile_site_missing');
      }
      if (activeRoutes.length > 0) {
        for (const route of activeRoutes) {
          if (!(await revalidateStripeRuntimeRoute(tx, route))) {
            throw new Error('stripe_binding_generation_retired');
          }
        }
        const activeOwnershipIds = [...new Set(activeRoutes.map((route) => route.ownershipId))];
        const activeOwnershipSet = new Set(activeOwnershipIds);
        const liveOwnershipRows = (await tx.execute(
          sql`SELECT DISTINCT ownership_id FROM (
                SELECT ownership_id
                FROM stripe_site_bindings
                WHERE site_id = ${siteRow.id} AND status = 'active'
                UNION
                SELECT sam.ownership_id
                FROM stripe_account_mappings sam
                INNER JOIN stripe_account_ownership sao
                  ON sao.id = sam.ownership_id
                  AND sao.status = 'claimed'
                  AND sao.current_claim_version = sam.claim_version
                INNER JOIN stripe_account_claim_generations sacg
                  ON sacg.ownership_id = sam.ownership_id
                  AND sacg.claim_version = sam.claim_version
                  AND sacg.active_site_id = ${siteRow.id}
                  AND sacg.status = 'active'
                WHERE sam.site_id = ${siteRow.id}
                  AND sam.source_kind = 'legacy'
                  AND sam.source_uid = ${`legacy-site-${siteRow.id}`}
                  AND sam.status = 'active'
              ) current_active_ownerships`,
        )) as unknown as Array<{ ownership_id?: number }>;
        for (const liveRow of liveOwnershipRows) {
          const liveOwnershipId = Number(liveRow.ownership_id);
          if (Number.isFinite(liveOwnershipId) && !activeOwnershipSet.has(liveOwnershipId)) {
            throw new Error('stripe_binding_generation_retired');
          }
        }
        const activeIdList = sql.join(
          activeOwnershipIds.map((id) => sql`${id}`),
          sql`, `,
        );
        const orphanRows = (await tx.execute(
          sql`SELECT COUNT(*)::int AS orphan_count FROM stripe_subscriptions
              WHERE site_id = ${siteRow.id}
                AND ownership_id IS NOT NULL
                AND ownership_id NOT IN (${activeIdList})
                AND status IN (${sql.join(
                  OPEN_SUBSCRIPTION_STATUSES.map((s) => sql`${s}`),
                  sql`, `,
                )})`,
        )) as unknown as Array<{ orphan_count?: number }>;
        if (Number(orphanRows[0]?.orphan_count ?? 0) > 0) {
          await tx.execute(
            sql`UPDATE stripe_subscriptions
                SET status = 'detached', updated_at = now()
                WHERE site_id = ${siteRow.id}
                  AND ownership_id IS NOT NULL
                  AND ownership_id NOT IN (${activeIdList})
                  AND status IN (${sql.join(
                    OPEN_SUBSCRIPTION_STATUSES.map((s) => sql`${s}`),
                    sql`, `,
                  )})`,
          );
        }
        // Only detach legacy `ownership_id IS NULL` subscriptions when EVERY
        // active binding on the site resolved (checked via `liveOwnershipRows`
        // above) AND returned 404, and no route observed the subscription.
        for (const [subId, missingRoutes] of nullOwnershipMissingByRoute.entries()) {
          if (nullOwnershipFoundSubs.has(subId) || missingRoutes.size < activeOwnershipIds.length) {
            continue;
          }
          const [lockedSub] = (await tx.execute(
            sql`SELECT updated_at, ownership_id
                FROM stripe_subscriptions
                WHERE site_id = ${siteRow.id} AND stripe_subscription_id = ${subId}
                FOR UPDATE`,
          )) as unknown as Array<{ updated_at: Date | string; ownership_id: number | null }>;
          if (!lockedSub || lockedSub.ownership_id !== null) continue;
          const currentUpdatedMs = new Date(lockedSub.updated_at).getTime();
          const staleOk = refreshPlan.bypassFreshnessThrottle
            ? (() => {
                const snapshotMs = nullOwnershipSnapshotMs.get(subId);
                return snapshotMs !== undefined && currentUpdatedMs <= snapshotMs;
              })()
            : currentUpdatedMs < refreshPlan.staleBefore.getTime();
          if (staleOk) {
            await detachSubscriptionRow(tx, siteRow.id, subId);
          }
        }
      } else {
        const keyRotated =
          lockedSite.stripe_secret_key !== siteRow.stripeSecretKey ||
          (siteRow.stripeSecretKeyCredentialVersion !== undefined &&
            lockedSite.stripe_secret_key_credential_version !==
              siteRow.stripeSecretKeyCredentialVersion);
        if (keyRotated) {
          throw new Error('stripe_credential_rotated');
        }
        const liveV2Enabled = (options?.isV2Enabled ?? stripeIntegrationV2Enabled)();
        const liveControlPlaneRows = (await tx.execute(
          liveV2Enabled
            ? sql`SELECT COUNT(*)::int AS active_count FROM (
                    SELECT ownership_id
                    FROM stripe_site_bindings
                    WHERE site_id = ${siteRow.id} AND status = 'active'
                    UNION
                    SELECT sam.ownership_id
                    FROM stripe_account_mappings sam
                    INNER JOIN stripe_account_ownership sao
                      ON sao.id = sam.ownership_id
                      AND sao.status = 'claimed'
                      AND sao.current_claim_version = sam.claim_version
                    INNER JOIN stripe_account_claim_generations sacg
                      ON sacg.ownership_id = sam.ownership_id
                      AND sacg.claim_version = sam.claim_version
                      AND sacg.active_site_id = ${siteRow.id}
                      AND sacg.status = 'active'
                    WHERE sam.site_id = ${siteRow.id}
                      AND sam.source_kind = 'legacy'
                      AND sam.source_uid = ${`legacy-site-${siteRow.id}`}
                      AND sam.status = 'active'
                  ) current_active_ownerships`
            : sql`SELECT COUNT(*)::int AS active_count
                  FROM stripe_site_bindings
                  WHERE site_id = ${siteRow.id} AND status = 'active'`,
        )) as unknown as Array<{ active_count?: number }>;
        if (Number(liveControlPlaneRows[0]?.active_count ?? 0) > 0) {
          throw new Error('stripe_credential_rotated');
        }
      }
      await tx
        .update(sites)
        .set({ stripeLastReconciledAt: sql`now()` })
        .where(sql`id = ${siteRow.id}`);
    });
    return { site_id: siteRow.id, pulled };
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    return {
      site_id: siteRow.id,
      pulled,
      error:
        msg === 'stripe_credential_rotated'
          ? 'stripe_credential_rotated'
          : msg === 'stripe_binding_generation_retired'
            ? 'stripe_binding_generation_retired'
            : 'stripe_reconcile_failed',
    };
  }
}

export async function reconcileAllSites(options?: {
  db?: typeof db;
  isV2Enabled?: () => boolean;
  reconcileSiteFn?: typeof reconcileSite;
}): Promise<{ sites: number; results: ReconcileResult[] }> {
  const conn = options?.db ?? db;
  const v2Enabled = (options?.isV2Enabled ?? stripeIntegrationV2Enabled)();
  const openStatusList = sql.join(
    OPEN_SUBSCRIPTION_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  );
  const hasOpenSubscriptionsSql = sql`EXISTS (
    SELECT 1 FROM stripe_subscriptions ss
    WHERE ss.site_id = ${sites.id}
      AND ss.status IN (${openStatusList})
  )`;
  const siteRows = await conn
    .select({
      id: sites.id,
      stripeSecretKey: sites.stripeSecretKey,
      stripeSecretKeyCiphertextKeyId: sites.stripeSecretKeyCiphertextKeyId,
      stripeSecretKeyCredentialVersion: sites.stripeSecretKeyCredentialVersion,
      stripeLastReconciledAt: sites.stripeLastReconciledAt,
    })
    .from(sites)
    .where(
      v2Enabled
        ? sql`${sites.archivedAt} IS NULL AND (${sites.stripeSecretKey} IS NOT NULL OR EXISTS (SELECT 1 FROM stripe_site_bindings sb WHERE sb.site_id = ${sites.id} AND sb.org_id = ${sites.orgId} AND sb.status = 'active') OR ${hasOpenSubscriptionsSql})`
        : sql`${sites.archivedAt} IS NULL AND (${sites.stripeSecretKey} IS NOT NULL OR ${hasOpenSubscriptionsSql})`,
    );

  const runSite = options?.reconcileSiteFn ?? reconcileSite;
  const results: ReconcileResult[] = [];
  for (const site of siteRows) {
    results.push(await runSite(site, options?.db ? { db: options.db } : undefined));
  }
  return { sites: siteRows.length, results };
}
