// Cron and synchronous pings share a single atomic claim path.
// HTTP discipline (§4): 10s timeout, 2xx only, no redirect following, at most
// 1KB of the response body into last_error, and the failing status code is
// recorded verbatim (CF can eat 502/504 bodies — last_http_status is the
// diagnostic source of truth). Backoff/dead terminal: backoff.ts.
import { and, eq, sql } from 'drizzle-orm';

import { systemDb as db } from '@/lib/db/tenant';
import {
  eventDeliveries,
  notificationEndpoints,
  organization,
  outboundEvents,
  sites,
} from '@/db/schema';
import { decrypt } from '@/lib/crypto';
import {
  EVENT_API_VERSION,
  larkConfigSchema,
  slackConfigSchema,
  webhookConfigSchema,
  type OutboundEnvelope,
} from './types';
import { nextRetry } from './backoff';
import { deliverLark } from './transports/lark';
import { deliverSlack } from './transports/slack';
import { deliverWebhook } from './transports/webhook';
import { DeliveryFailure } from './transports/failure';

const CLAIM_LIMIT = 20;

type DeliveryRow = typeof eventDeliveries.$inferSelect;

// Claim one row immediately before work, never a batch waiting on slow HTTP.
// A millisecond-normalized DB deadline doubles as the fencing value on writes.
// Moving failed -> pending also keeps replay from rearming live attempts.
const UNCERTAIN = 'dispatch_started_review_before_replay';
export async function claimDelivery(id?: number): Promise<DeliveryRow | undefined> {
  const [claimed] = await db
    .update(eventDeliveries)
    .set({
      status: 'pending',
      nextAttemptAt: sql`date_trunc('milliseconds', clock_timestamp()) + interval '60 seconds'`,
    })
    .where(sql`id = (
    SELECT id FROM event_deliveries
    WHERE status IN ('pending','failed') AND next_attempt_at <= now()
    ${id === undefined ? sql`` : sql`AND id = ${id}`}
    ORDER BY next_attempt_at, id LIMIT 1 FOR UPDATE SKIP LOCKED
  )`)
    .returning();
  return claimed;
}

function owns(row: DeliveryRow) {
  return and(
    eq(eventDeliveries.id, row.id),
    eq(eventDeliveries.status, 'pending'),
    eq(eventDeliveries.nextAttemptAt, row.nextAttemptAt),
  );
}

// Lark/Slack have no receiver-side idempotency contract. Persist the start of
// the external effect after validation. An abandoned send requires inspection.
export async function markDispatch(row: DeliveryRow) {
  const [owned] = await db
    .update(eventDeliveries)
    .set({ lastError: UNCERTAIN })
    .where(and(owns(row), sql`next_attempt_at > clock_timestamp() + interval '15 seconds'`))
    .returning({ id: eventDeliveries.id });
  if (!owned) throw new DeliveryFailure('delivery_lease_lost');
}

async function loadEnvelope(eventId: number): Promise<OutboundEnvelope | null> {
  const [event] = await db.select().from(outboundEvents).where(eq(outboundEvents.id, eventId));
  if (!event) return null;
  let site: OutboundEnvelope['site'] = null;
  if (event.siteId != null) {
    const [s] = await db
      .select({ id: sites.id, domain: sites.domain })
      .from(sites)
      .where(eq(sites.id, event.siteId));
    if (s) site = { id: s.id, domain: s.domain };
  }
  const [org] = await db
    .select({ slug: organization.slug })
    .from(organization)
    .where(eq(organization.id, event.orgId));
  return {
    id: event.eventUid,
    type: event.eventType,
    api_version: EVENT_API_VERSION,
    created_at: event.createdAt,
    org_id: event.orgId,
    ...(org?.slug ? { org_slug: org.slug } : {}),
    site,
    data: (event.payloadJson ?? {}) as Record<string, unknown>,
  };
}

async function deliverOne(
  delivery: DeliveryRow,
  now: Date,
): Promise<'succeeded' | 'failed' | 'dead' | 'skipped'> {
  const [endpoint] = await db
    .select()
    .from(notificationEndpoints)
    .where(eq(notificationEndpoints.id, delivery.endpointId));

  const failDead = async (error: string, httpStatus?: number) => {
    const [saved] = await db
      .update(eventDeliveries)
      .set({
        status: 'dead',
        attemptCount: delivery.attemptCount + 1,
        lastAttemptAt: now,
        lastError: error.slice(0, 1024),
        lastHttpStatus: httpStatus ?? null,
      })
      .where(owns(delivery))
      .returning({ id: eventDeliveries.id });
    if (!saved) return 'skipped' as const;
    return 'dead' as const;
  };

  if (delivery.lastError === UNCERTAIN) return failDead('outcome_unknown_review_before_replay');
  if (!endpoint) return failDead('endpoint_deleted');
  if (endpoint.status !== 'active') return failDead(`endpoint_${endpoint.status}`);

  const envelope = await loadEnvelope(delivery.eventId);
  if (!envelope) return failDead('event_deleted');

  try {
    const plain = decrypt(endpoint.encryptedConfig, endpoint.ciphertextKeyId);
    if (!plain) throw new DeliveryFailure('config_decrypt_failed', { retryable: false });

    switch (endpoint.transport) {
      case 'lark':
        await deliverLark(envelope, larkConfigSchema.parse(JSON.parse(plain)), () =>
          markDispatch(delivery),
        );
        break;
      case 'slack':
        await deliverSlack(envelope, slackConfigSchema.parse(JSON.parse(plain)), () =>
          markDispatch(delivery),
        );
        break;
      case 'webhook':
        await deliverWebhook(envelope, webhookConfigSchema.parse(JSON.parse(plain)));
        break;
      default:
        throw new DeliveryFailure(`transport_not_implemented:${endpoint.transport}`, {
          retryable: false,
        });
    }
  } catch (err) {
    const failure =
      err instanceof DeliveryFailure ? err : new DeliveryFailure((err as Error).message);
    if (!failure.retryable) return failDead(failure.message, failure.httpStatus);

    const attempts = delivery.attemptCount + 1;
    const retry = nextRetry(attempts, now);
    const [saved] = await db
      .update(eventDeliveries)
      .set({
        status: retry.status,
        attemptCount: attempts,
        nextAttemptAt: retry.nextAttemptAt ?? delivery.nextAttemptAt,
        lastAttemptAt: now,
        lastError: failure.message.slice(0, 1024),
        lastHttpStatus: failure.httpStatus ?? null,
      })
      .where(owns(delivery))
      .returning({ id: eventDeliveries.id });
    if (!saved) return 'skipped' as const;
    return retry.status;
  }
  // A DB error after remote acceptance is not a transport failure.
  const [saved] = await db
    .update(eventDeliveries)
    .set({
      status: 'succeeded',
      attemptCount: delivery.attemptCount + 1,
      lastAttemptAt: now,
      deliveredAt: now,
      lastError: null,
      lastHttpStatus: null,
    })
    .where(owns(delivery))
    .returning({ id: eventDeliveries.id });
  if (!saved) return 'skipped' as const;
  // Circuit breaker (design §4): any success proves the endpoint is alive —
  // clear the consecutive-fully-failed-days counter immediately rather than
  // waiting for the daily circuit-breaker pass to observe it.
  if (endpoint.consecutiveFailures > 0) {
    await db
      .update(notificationEndpoints)
      .set({ consecutiveFailures: 0 })
      .where(eq(notificationEndpoints.id, endpoint.id));
  }
  return 'succeeded';
}

export type RunnerResult = {
  claimed: number;
  succeeded: number;
  failed: number;
  dead: number;
  skipped: number;
};

// Synchronous single-delivery path for POST /api/webhook-endpoints/[id]/test
// (design §7: `arcops webhook test` fires a `ping` event delivered for real) —
// the test verb needs the outcome now, not on the next runner tick. Same
// deliverOne semantics (status machine, backoff, failure recording) as the
// async tick. 'skipped' = row vanished or is not in a deliverable state.
export async function deliverDeliveryById(
  id: number,
): Promise<'succeeded' | 'failed' | 'dead' | 'skipped'> {
  const delivery = await claimDelivery(id);
  if (!delivery) return 'skipped';
  return deliverOne(delivery, new Date());
}

export async function runPendingDeliveries(limit = CLAIM_LIMIT): Promise<RunnerResult> {
  const result: RunnerResult = { claimed: 0, succeeded: 0, failed: 0, dead: 0, skipped: 0 };
  while (result.claimed < limit) {
    const delivery = await claimDelivery();
    if (!delivery) break;
    result.claimed++;
    try {
      const outcome = await deliverOne(delivery, new Date());
      result[outcome]++;
    } catch {
      console.error(`[events] delivery ${delivery.id} interrupted`);
      result.failed++;
    }
  }
  return result;
}
