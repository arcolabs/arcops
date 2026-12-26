import { db } from './db';
import {
  stripeWebhookEvents,
  stripeWebhookEventReservations,
  idempotencyRecords,
  outboundEvents,
  eventDeliveries,
  emailOauthSessions,
  platformBillingEvents,
} from '@/db/schema';
import { sql, lt, and, inArray } from 'drizzle-orm';

// Nightly retention job. Keeps stripe_webhook_events rows (their per-site
// UNIQUE event key guarantees idempotency) but drops the bulky raw
// payload after 30 days - kept only for replay and debugging.
//
// Also reaps expired idempotency_records (C1/KEH-116): once a record is past
// its expires_at (24h retention) it will never be replayed again, so the row -
// done or stranded in_progress - is safe to delete. This bounds table growth.
//
// S8d (design §2): outbound_events payload_json is nulled after 30 days (the
// row + event_type stay for audit); terminal event_deliveries (succeeded/dead)
// are deleted after 90 days.

export interface CleanupResult {
  payloads_pruned: number;
  platform_billing_payloads_pruned: number;
  idempotency_records_pruned: number;
  event_payloads_pruned: number;
  event_deliveries_pruned: number;
  email_oauth_sessions_pruned: number;
}

export async function runNightlyCleanup(): Promise<CleanupResult> {
  const payloadResult = await db
    .update(stripeWebhookEvents)
    .set({ payloadJson: null })
    .where(
      sql`${stripeWebhookEvents.payloadJson} IS NOT NULL AND ${stripeWebhookEvents.receivedAt} < now() - interval '30 days'`,
    );
  const v2PayloadResult = await db
    .update(stripeWebhookEventReservations)
    .set({ payloadJson: null })
    .where(
      sql`${stripeWebhookEventReservations.payloadJson} IS NOT NULL AND ${stripeWebhookEventReservations.receivedAt} < now() - interval '30 days'`,
    );
  const platformBillingPayloadResult = await db
    .update(platformBillingEvents)
    .set({ payloadJson: null })
    .where(
      sql`${platformBillingEvents.payloadJson} IS NOT NULL AND ${platformBillingEvents.receivedAt} < now() - interval '30 days'`,
    );

  const idemResult = await db
    .delete(idempotencyRecords)
    .where(lt(idempotencyRecords.expiresAt, new Date()));

  const eventPayloadResult = await db
    .update(outboundEvents)
    .set({ payloadJson: sql`'null'::jsonb` })
    .where(
      sql`${outboundEvents.payloadJson} IS NOT NULL AND ${outboundEvents.createdAt} < now() - interval '30 days'`,
    );

  const deliveryResult = await db
    .delete(eventDeliveries)
    .where(
      and(
        inArray(eventDeliveries.status, ['succeeded', 'dead']),
        lt(eventDeliveries.createdAt, new Date(Date.now() - 90 * 24 * 60 * 60 * 1000)),
      ),
    );

  // OAuth state is single-use and expires after ten minutes. Keep a one-day
  // diagnostic window, then remove the encrypted PKCE verifier regardless of
  // whether the callback was completed.
  const emailOauthResult = await db
    .delete(emailOauthSessions)
    .where(sql`${emailOauthSessions.expiresAt} < now() - interval '1 day'`);

  return {
    payloads_pruned:
      Number((payloadResult as any).count ?? 0) + Number((v2PayloadResult as any).count ?? 0),
    platform_billing_payloads_pruned: Number((platformBillingPayloadResult as any).count ?? 0),
    idempotency_records_pruned: Number((idemResult as any).count ?? 0),
    event_payloads_pruned: Number((eventPayloadResult as any).count ?? 0),
    event_deliveries_pruned: Number((deliveryResult as any).count ?? 0),
    email_oauth_sessions_pruned: Number((emailOauthResult as any).count ?? 0),
  };
}
