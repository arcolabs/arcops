import type { DBOrTx } from '@/db/types';
import { eventDeliveries, notificationEndpoints, outboundEvents } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { rateLimit } from '@/lib/rate-limit';
import { newEventUid } from './ids';
import { matchesSubscription } from './matching';

const EMIT_LIMIT_PER_MINUTE = 120;

export type EmitInput = {
  orgId: string;
  siteId?: number | null;
  type: string;
  data: Record<string, unknown>;
  deliverAfterMs?: number;
};

export type EmitResult = {
  eventId: number;
  eventUid: string;
  deliveryCount: number;
};

// Low-level transactional outbox primitive. Callers that already own a
// business transaction pass that transaction so the domain state, event row,
// and expanded deliveries commit atomically.
export async function emitEventWithDb(input: EmitInput, db: DBOrTx): Promise<EmitResult | null> {
  const storm = rateLimit(`emit:${input.orgId}:${input.type}`, {
    limit: EMIT_LIMIT_PER_MINUTE,
    windowMs: 60 * 1_000,
  });
  if (!storm.allowed) {
    console.error(
      `[events] emit storm-dropped org=${input.orgId} type=${input.type} ` +
        `(>${EMIT_LIMIT_PER_MINUTE}/min)`,
    );
    return null;
  }

  const siteId = input.siteId ?? null;
  const [event] = await db
    .insert(outboundEvents)
    .values({
      eventUid: newEventUid(),
      orgId: input.orgId,
      siteId,
      eventType: input.type,
      payloadJson: input.data,
    })
    .returning({ id: outboundEvents.id, eventUid: outboundEvents.eventUid });

  const endpoints = await db
    .select({
      id: notificationEndpoints.id,
      enabledEvents: notificationEndpoints.enabledEvents,
      siteFilter: notificationEndpoints.siteFilter,
      status: notificationEndpoints.status,
    })
    .from(notificationEndpoints)
    .where(eq(notificationEndpoints.orgId, input.orgId));

  const now = new Date();
  const nextAttemptAt = input.deliverAfterMs ? new Date(now.getTime() + input.deliverAfterMs) : now;
  const matched = endpoints.filter(
    (endpoint) =>
      endpoint.status === 'active' &&
      matchesSubscription(
        {
          enabledEvents: endpoint.enabledEvents ?? [],
          siteFilter: endpoint.siteFilter ?? null,
        },
        input.type,
        siteId,
      ),
  );

  if (matched.length > 0) {
    await db.insert(eventDeliveries).values(
      matched.map((endpoint) => ({
        eventId: event.id,
        endpointId: endpoint.id,
        status: 'pending',
        nextAttemptAt,
      })),
    );
  }

  return {
    eventId: event.id,
    eventUid: event.eventUid,
    deliveryCount: matched.length,
  };
}
