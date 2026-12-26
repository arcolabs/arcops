import Stripe from 'stripe';
import { db } from './db';
import type { BackfillCursor, BackfillStatus } from './stripe-types';
import { sites } from '@/db/schema';
import { eq, inArray, sql } from 'drizzle-orm';
import type { DBOrTx } from '@/db/types';
import {
  upsertCustomer,
  upsertInvoice,
  upsertCharge,
  upsertRefund,
  upsertDisputeFromSnapshot,
  syncSubscriptionOrDetach,
  warmChargeInvoiceTags,
  warmChargeLinkedTags,
  warmInvoicePaymentIntentTags,
  type StripeAppRunTracking,
} from './stripe-router';
import { resolveSiteStripeContext, type SiteStripeContext } from './stripe-app-isolation';
import { acquireProductIdentityLock } from './growth/identity';
import {
  revalidateStripeRuntimeRoute,
  resolveStripeRuntimeRoute,
  stripeApiKeyForSite,
  stripeIntegrationV2Enabled,
} from './stripe-control-plane';
import type { StripeRuntimeRoute } from './stripe-control-plane';

// One-time full-history backfill. Runs in chunks so a crash or restart resumes
// from the per-stream cursor stored on the site row. Stripe paginates
// newest-first; we advance each stream via `starting_after = last-seen-id`
// until `has_more=false`.
//
// Dependency order (customers → subscriptions → invoices → charges → refunds)
// matches reconcile so classification at write time sees parents.

const PAGE_LIMIT = 100;
const CHUNK_LIMIT = 500;
const DONE_MARKER = '__done__';

type StreamName = keyof BackfillCursor;

const STREAM_ORDER: StreamName[] = [
  'customers_after',
  'subscriptions_after',
  'invoices_after',
  'charges_after',
  'refunds_after',
  'disputes_after',
];

interface BackfillResult {
  site_id: number;
  processed: number;
  status: BackfillStatus;
  error?: string;
}

function emptyCursor(): BackfillCursor {
  return {
    customers_after: null,
    subscriptions_after: null,
    invoices_after: null,
    charges_after: null,
    refunds_after: null,
    disputes_after: null,
  };
}

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function parseRawCursorObject(raw: unknown): Record<string, any> | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return isRecord(raw) ? raw : null;
}

export function readScopedBackfillCursor(raw: unknown, ownershipId: number | null): BackfillCursor {
  const parsed = parseRawCursorObject(raw);
  if (!parsed) return emptyCursor();
  if (ownershipId != null) {
    const byOwnership = isRecord(parsed.by_ownership) ? parsed.by_ownership : null;
    const scoped = byOwnership ? byOwnership[String(ownershipId)] : null;
    if (isRecord(scoped)) {
      return { ...emptyCursor(), ...scoped };
    }
    if (parsed.ownership_id === ownershipId) {
      return {
        ...emptyCursor(),
        ...Object.fromEntries(STREAM_ORDER.map((k) => [k, parsed[k] ?? null])),
      } as BackfillCursor;
    }
    // Never inherit another ownership's `starting_after` object IDs or `__done__` markers.
    return emptyCursor();
  }
  if (isRecord(parsed.legacy)) {
    return { ...emptyCursor(), ...parsed.legacy };
  }
  if (parsed.ownership_id != null) {
    // Legacy rollback must never consume a managed ownership's root stream cursors.
    return emptyCursor();
  }
  return {
    ...emptyCursor(),
    ...Object.fromEntries(STREAM_ORDER.map((k) => [k, parsed[k] ?? null])),
  } as BackfillCursor;
}

export function mergeScopedBackfillCursor(
  raw: unknown,
  ownershipId: number | null,
  cursor: BackfillCursor,
): Record<string, any> {
  const existing = parseRawCursorObject(raw);
  const existingMap =
    existing && isRecord(existing.by_ownership) ? { ...existing.by_ownership } : {};
  const existingLegacy =
    existing && isRecord(existing.legacy)
      ? { ...existing.legacy }
      : existing && existing.ownership_id == null
        ? (() => {
            const top = Object.fromEntries(
              STREAM_ORDER.filter((k) => existing[k] !== undefined).map((k) => [k, existing[k]]),
            );
            return Object.keys(top).length > 0 ? top : null;
          })()
        : null;

  if (ownershipId == null) {
    return {
      ...cursor,
      legacy: { ...cursor },
      ...(Object.keys(existingMap).length > 0 ? { by_ownership: existingMap } : {}),
    };
  }
  existingMap[String(ownershipId)] = { ...cursor };
  return {
    ownership_id: ownershipId,
    by_ownership: existingMap,
    ...(existingLegacy ? { legacy: existingLegacy } : {}),
  };
}

export function resetScopedBackfillStreams(
  raw: unknown,
  ownershipId: number | null,
  streams: readonly StreamName[],
): Record<string, any> {
  const updated = readScopedBackfillCursor(raw, ownershipId);
  for (const stream of streams) {
    updated[stream] = null;
  }
  return mergeScopedBackfillCursor(raw, ownershipId, updated);
}

export async function backfillSite(
  siteRow: {
    id: number;
    stripeSecretKey: string | null;
    stripeSecretKeyCiphertextKeyId?: string | null;
    stripeBackfillCursor: any;
    stripeBackfillProgress: number | null;
  },
  options?: { siteStripeContext?: SiteStripeContext | null },
): Promise<BackfillResult> {
  const runtimeRoute: StripeRuntimeRoute | null = stripeIntegrationV2Enabled()
    ? await resolveStripeRuntimeRoute(siteRow.id)
    : null;
  const apiKey = stripeIntegrationV2Enabled()
    ? (runtimeRoute?.apiKey ?? null)
    : await stripeApiKeyForSite(
        siteRow.id,
        siteRow.stripeSecretKey,
        siteRow.stripeSecretKeyCiphertextKeyId,
      );
  if (!apiKey) {
    await db.update(sites).set({ stripeBackfillStatus: 'failed' }).where(eq(sites.id, siteRow.id));
    return {
      site_id: siteRow.id,
      processed: 0,
      status: 'failed',
      error: stripeIntegrationV2Enabled()
        ? 'stripe binding unavailable'
        : 'missing or undecryptable api key',
    };
  }
  const stripe = new Stripe(apiKey);
  const siteStripeContext =
    options?.siteStripeContext !== undefined
      ? options.siteStripeContext
      : await resolveSiteStripeContext(db, siteRow.id, { targetApiKey: apiKey });
  const runTracking: StripeAppRunTracking = {
    rejectedInvoiceIds: new Set(),
    rejectedPaymentIntentIds: new Set(),
    rejectedChargeIds: new Set(),
    piAppTagCache: new Map(),
    chargeInvoiceAppTagCache: new Map(),
    chargeAppTagCache: new Map(),
  };
  const routerOpts = {
    siteStripeContext,
    runTracking,
    ownershipId: runtimeRoute?.ownershipId ?? null,
  };

  let currentRawCursor: unknown = siteRow.stripeBackfillCursor;
  const ownershipId = runtimeRoute?.ownershipId ?? null;
  const cursor = readScopedBackfillCursor(currentRawCursor, ownershipId);
  let processed = 0;
  let progress = siteRow.stripeBackfillProgress ?? 0;

  await db.update(sites).set({ stripeBackfillStatus: 'running' }).where(eq(sites.id, siteRow.id));

  const saveCheckpoint = async () => {
    currentRawCursor = mergeScopedBackfillCursor(currentRawCursor, ownershipId, cursor);
    await db
      .update(sites)
      .set({ stripeBackfillCursor: currentRawCursor, stripeBackfillProgress: progress })
      .where(eq(sites.id, siteRow.id));
  };

  // handler accepts DBOrTx so it can be called inside a transaction (tx)
  const pullStream = async (
    field: StreamName,
    list: (params: any) => Stripe.ApiListPromise<any>,
    handler: (tx: DBOrTx, item: any) => Promise<unknown>,
    beforePageTx?: (items: any[]) => Promise<void>,
    beforePageItemsTx?: (tx: DBOrTx) => Promise<void>,
  ): Promise<void> => {
    if (cursor[field] === DONE_MARKER) return;
    while (processed < CHUNK_LIMIT) {
      const params: any = { limit: PAGE_LIMIT };
      if (cursor[field] && cursor[field] !== DONE_MARKER) params.starting_after = cursor[field];
      const page = await list(params);
      if (page.data.length === 0) {
        cursor[field] = DONE_MARKER;
        await saveCheckpoint();
        return;
      }
      if (beforePageTx) await beforePageTx(page.data);
      // Batch the page in one transaction for consistency. Each upsert is
      // idempotent — a crash mid-page will re-process the page on restart.
      await db.transaction(async (tx) => {
        if (beforePageItemsTx) await beforePageItemsTx(tx);
        if (
          runtimeRoute &&
          !(await revalidateStripeRuntimeRoute(tx, runtimeRoute, {
            lockProductIdentity: field === 'customers_after',
          }))
        ) {
          throw new Error('stripe_binding_generation_retired');
        }
        for (const item of page.data) {
          await handler(tx, item);
        }
      });
      cursor[field] = page.data[page.data.length - 1].id;
      processed += page.data.length;
      progress += page.data.length;
      if (!page.has_more) {
        cursor[field] = DONE_MARKER;
        await saveCheckpoint();
        return;
      }
      await saveCheckpoint();
    }
  };

  try {
    for (const stream of STREAM_ORDER) {
      if (processed >= CHUNK_LIMIT) break;
      switch (stream) {
        case 'customers_after':
          await pullStream(
            stream,
            (p) => stripe.customers.list(p),
            (tx, c) => upsertCustomer(tx, siteRow.id, c, null, routerOpts),
            undefined,
            (tx) => acquireProductIdentityLock(tx, siteRow.id),
          );
          break;
        case 'subscriptions_after':
          await pullStream(
            stream,
            (p) => stripe.subscriptions.list({ ...p, status: 'all' }),
            (tx, s) =>
              syncSubscriptionOrDetach(tx, siteRow.id, s, null, {
                ...routerOpts,
                onlyIfNotDetached: true,
              }),
          );
          break;
        case 'invoices_after':
          // Expand `payments` so we capture the invoice↔PaymentIntent link —
          // Stripe removed invoice.charge and invoice.payment_intent in 2024-09+.
          // upsertInvoice is async but with payments expanded + pre-warmed PI tags
          // takes the fast path inside the DB transaction.
          await pullStream(
            stream,
            (p) => stripe.invoices.list({ ...p, expand: ['data.payments'] }),
            (tx, i) => upsertInvoice(tx, siteRow.id, i, null, undefined, routerOpts),
            !siteStripeContext?.isPrimarySiteForAccount ||
              (siteStripeContext?.sharedSiteIds.length ?? 0) > 1
              ? (items) => warmInvoicePaymentIntentTags(items, stripe, runTracking)
              : undefined,
          );
          break;
        case 'charges_after':
          // Expand the payment_intent so the classifier can see PI metadata
          // (e.g. `type=topup`) without a second round-trip per charge.
          await pullStream(
            stream,
            (p) => stripe.charges.list({ ...p, expand: ['data.payment_intent'] }),
            (tx, c) => upsertCharge(tx, siteRow.id, c, null, routerOpts),
            siteStripeContext &&
              (!siteStripeContext.isPrimarySiteForAccount ||
                siteStripeContext.sharedSiteIds.length > 1)
              ? (items) => warmChargeInvoiceTags(items, db, siteStripeContext, stripe, runTracking)
              : undefined,
          );
          break;
        case 'refunds_after':
          await pullStream(
            stream,
            (p) => stripe.refunds.list(p),
            (tx, r) => upsertRefund(tx, siteRow.id, r, null, routerOpts),
            siteStripeContext?.isPrimarySiteForAccount && siteStripeContext.sharedSiteIds.length > 1
              ? (items) => warmChargeLinkedTags(items, db, siteStripeContext, stripe, runTracking)
              : undefined,
          );
          break;
        case 'disputes_after':
          // Disputes are otherwise only populated by live webhooks — without
          // this pass, any pre-install dispute silently distorts net revenue.
          await pullStream(
            stream,
            (p) => stripe.disputes.list(p),
            (tx, d) => upsertDisputeFromSnapshot(tx, siteRow.id, d, null, routerOpts),
            siteStripeContext?.isPrimarySiteForAccount && siteStripeContext.sharedSiteIds.length > 1
              ? (items) => warmChargeLinkedTags(items, db, siteStripeContext, stripe, runTracking)
              : undefined,
          );
          break;
      }
    }

    const allDone = STREAM_ORDER.every((s) => cursor[s] === DONE_MARKER);
    if (allDone) {
      await db
        .update(sites)
        .set({ stripeBackfillStatus: 'completed' })
        .where(eq(sites.id, siteRow.id));
      return { site_id: siteRow.id, processed, status: 'completed' };
    }
    return { site_id: siteRow.id, processed, status: 'running' };
  } catch (err) {
    const retired = err instanceof Error && err.message === 'stripe_binding_generation_retired';
    await db.update(sites).set({ stripeBackfillStatus: 'failed' }).where(eq(sites.id, siteRow.id));
    if (!retired) {
      await saveCheckpoint();
    }
    return {
      site_id: siteRow.id,
      processed,
      status: 'failed',
      error:
        runtimeRoute || retired ? 'stripe_binding_generation_retired' : 'stripe_backfill_failed',
    };
  }
}

export async function runBackfills(): Promise<{ sites: number; results: BackfillResult[] }> {
  const siteRows = await db
    .select({
      id: sites.id,
      stripeSecretKey: sites.stripeSecretKey,
      stripeSecretKeyCiphertextKeyId: sites.stripeSecretKeyCiphertextKeyId,
      stripeBackfillCursor: sites.stripeBackfillCursor,
      stripeBackfillProgress: sites.stripeBackfillProgress,
    })
    .from(sites)
    .where(
      stripeIntegrationV2Enabled()
        ? sql`${sites.archivedAt} IS NULL AND ${sites.stripeBackfillStatus} IN ('pending', 'running') AND (${sites.stripeSecretKey} IS NOT NULL OR EXISTS (SELECT 1 FROM stripe_site_bindings sb WHERE sb.site_id = ${sites.id} AND sb.org_id = ${sites.orgId} AND sb.status = 'active'))`
        : sql`${sites.stripeSecretKey} IS NOT NULL AND ${sites.archivedAt} IS NULL AND ${sites.stripeBackfillStatus} IN ('pending', 'running')`,
    );

  const results: BackfillResult[] = [];
  for (const site of siteRows) {
    results.push(await backfillSite(site));
  }
  return { sites: siteRows.length, results };
}
