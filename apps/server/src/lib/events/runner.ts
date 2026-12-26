// Delivery runner (design §4): claims due deliveries and POSTs them via the
// per-transport deliver functions. Runs on a 10s tick from the nitro cron
// plugin under the same single-replica assumption as the rest of the crons —
// FOR UPDATE SKIP LOCKED is a defensive habit, not a multi-replica promise.
//
// HTTP discipline (§4): 10s timeout, 2xx only, no redirect following, at most
// 1KB of the response body into last_error, and the failing status code is
// recorded verbatim (CF can eat 502/504 bodies — last_http_status is the
// diagnostic source of truth). Backoff/dead terminal: backoff.ts.
import { eq, sql } from 'drizzle-orm';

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

// Claim due deliveries. The lock is held only for the claim itself; delivery
// (slow HTTP) happens outside the transaction. A crash mid-delivery leaves the
// row pending/failed with next_attempt_at <= now, so the next tick picks it up
// again — at-least-once, consumer dedupes on arcops-event-id.
async function claimDue(limit: number): Promise<number[]> {
  return db.transaction(async (tx) => {
    const rows = await tx.execute(
      sql`SELECT id FROM event_deliveries
          WHERE status IN ('pending','failed') AND next_attempt_at <= now()
          ORDER BY next_attempt_at
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED`,
    );
    return (rows as unknown as Array<{ id: number | string }>).map((r) => Number(r.id));
  });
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
): Promise<'succeeded' | 'failed' | 'dead'> {
  const [endpoint] = await db
    .select()
    .from(notificationEndpoints)
    .where(eq(notificationEndpoints.id, delivery.endpointId));

  const failDead = async (error: string, httpStatus?: number) => {
    await db
      .update(eventDeliveries)
      .set({
        status: 'dead',
        attemptCount: delivery.attemptCount + 1,
        lastAttemptAt: now,
        lastError: error.slice(0, 1024),
        lastHttpStatus: httpStatus ?? null,
      })
      .where(eq(eventDeliveries.id, delivery.id));
    return 'dead' as const;
  };

  if (!endpoint) return failDead('endpoint_deleted');
  if (endpoint.status !== 'active') return failDead(`endpoint_${endpoint.status}`);

  const envelope = await loadEnvelope(delivery.eventId);
  if (!envelope) return failDead('event_deleted');

  try {
    const plain = decrypt(endpoint.encryptedConfig, endpoint.ciphertextKeyId);
    if (!plain) throw new DeliveryFailure('config_decrypt_failed', { retryable: false });

    switch (endpoint.transport) {
      case 'lark':
        await deliverLark(envelope, larkConfigSchema.parse(JSON.parse(plain)));
        break;
      case 'slack':
        await deliverSlack(envelope, slackConfigSchema.parse(JSON.parse(plain)));
        break;
      case 'webhook':
        await deliverWebhook(envelope, webhookConfigSchema.parse(JSON.parse(plain)));
        break;
      default:
        throw new DeliveryFailure(`transport_not_implemented:${endpoint.transport}`, {
          retryable: false,
        });
    }

    await db
      .update(eventDeliveries)
      .set({
        status: 'succeeded',
        attemptCount: delivery.attemptCount + 1,
        lastAttemptAt: now,
        deliveredAt: now,
        lastError: null,
        lastHttpStatus: null,
      })
      .where(eq(eventDeliveries.id, delivery.id));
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
  } catch (err) {
    const failure =
      err instanceof DeliveryFailure ? err : new DeliveryFailure((err as Error).message);
    if (!failure.retryable) return failDead(failure.message, failure.httpStatus);

    const attempts = delivery.attemptCount + 1;
    const retry = nextRetry(attempts, now);
    await db
      .update(eventDeliveries)
      .set({
        status: retry.status,
        attemptCount: attempts,
        nextAttemptAt: retry.nextAttemptAt ?? delivery.nextAttemptAt,
        lastAttemptAt: now,
        lastError: failure.message.slice(0, 1024),
        lastHttpStatus: failure.httpStatus ?? null,
      })
      .where(eq(eventDeliveries.id, delivery.id));
    return retry.status;
  }
}

export type RunnerResult = {
  claimed: number;
  succeeded: number;
  failed: number;
  dead: number;
};

// Synchronous single-delivery path for POST /api/webhook-endpoints/[id]/test
// (design §7: `arcops webhook test` fires a `ping` event delivered for real) —
// the test verb needs the outcome now, not on the next runner tick. Same
// deliverOne semantics (status machine, backoff, failure recording) as the
// async tick. 'skipped' = row vanished or is not in a deliverable state.
export async function deliverDeliveryById(
  id: number,
): Promise<'succeeded' | 'failed' | 'dead' | 'skipped'> {
  const [delivery] = await db.select().from(eventDeliveries).where(eq(eventDeliveries.id, id));
  if (!delivery || (delivery.status !== 'pending' && delivery.status !== 'failed'))
    return 'skipped';
  return deliverOne(delivery, new Date());
}

export async function runPendingDeliveries(limit = CLAIM_LIMIT): Promise<RunnerResult> {
  const ids = await claimDue(limit);
  const result: RunnerResult = { claimed: ids.length, succeeded: 0, failed: 0, dead: 0 };

  for (const id of ids) {
    const [delivery] = await db.select().from(eventDeliveries).where(eq(eventDeliveries.id, id));
    if (!delivery || (delivery.status !== 'pending' && delivery.status !== 'failed')) continue;
    try {
      const outcome = await deliverOne(delivery, new Date());
      result[outcome === 'succeeded' ? 'succeeded' : outcome === 'dead' ? 'dead' : 'failed'] += 1;
    } catch (err) {
      // deliverOne handles DeliveryFailure itself; this guards DB hiccups. The
      // row stays due and is retried next tick.
      console.error(`[events] delivery ${id} crashed: ${(err as Error).message}`);
      result.failed += 1;
    }
  }
  return result;
}
