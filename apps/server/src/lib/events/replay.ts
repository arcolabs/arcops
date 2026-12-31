// Replay (design §4): re-arm dead/failed deliveries, or re-send an event to a
// specific endpoint. Lib layer only — the API/CLI verbs land in 8d-2.
import { and, eq } from 'drizzle-orm';

import { systemDb as db } from '@/lib/db/tenant';
import { eventDeliveries, notificationEndpoints, outboundEvents } from '@/db/schema';

type DeliveryRow = typeof eventDeliveries.$inferSelect;

function rearmValues() {
  return {
    status: 'pending',
    attemptCount: 0,
    nextAttemptAt: new Date(),
    lastError: null,
    lastHttpStatus: null,
    deliveredAt: null,
  };
}

// Re-arm a single delivery. Only terminal-ish rows (failed | dead) can be
// replayed; pending/succeeded rows are returned as null (nothing to do).
export async function replayDelivery(deliveryId: number): Promise<DeliveryRow | null> {
  const [delivery] = await db
    .select()
    .from(eventDeliveries)
    .where(eq(eventDeliveries.id, deliveryId));
  if (!delivery || (delivery.status !== 'failed' && delivery.status !== 'dead')) return null;
  const [updated] = await db
    .update(eventDeliveries)
    .set(rearmValues())
    .where(and(eq(eventDeliveries.id, delivery.id), eq(eventDeliveries.status, delivery.status)))
    .returning();
  return updated ?? null;
}

// Re-send one event to one endpoint: re-arms the existing delivery row, or
// creates a fresh pending one when the endpoint wasn't subscribed at emit time.
export async function replayEventToEndpoint(
  eventUid: string,
  endpointUid: string,
): Promise<DeliveryRow | null> {
  const [event] = await db
    .select()
    .from(outboundEvents)
    .where(eq(outboundEvents.eventUid, eventUid));
  const [endpoint] = await db
    .select()
    .from(notificationEndpoints)
    .where(eq(notificationEndpoints.endpointUid, endpointUid));
  if (!event || !endpoint) return null;

  const [existing] = await db
    .select()
    .from(eventDeliveries)
    .where(and(eq(eventDeliveries.eventId, event.id), eq(eventDeliveries.endpointId, endpoint.id)));

  if (existing) {
    if (existing.status !== 'failed' && existing.status !== 'dead') return null;
    const [updated] = await db
      .update(eventDeliveries)
      .set(rearmValues())
      .where(and(eq(eventDeliveries.id, existing.id), eq(eventDeliveries.status, existing.status)))
      .returning();
    return updated ?? null;
  }

  const [created] = await db
    .insert(eventDeliveries)
    .values({
      eventId: event.id,
      endpointId: endpoint.id,
      status: 'pending',
      nextAttemptAt: new Date(),
    })
    .returning();
  return created ?? null;
}
