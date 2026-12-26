import { and, eq, or } from 'drizzle-orm';

import { stripeWebhookEvents } from '@/db/schema';

type WebhookEventConnection = {
  insert: (...args: any[]) => any;
  select: (...args: any[]) => any;
  update: (...args: any[]) => any;
};

export type StripeWebhookReservation =
  | { action: 'process'; id: number }
  | { action: 'duplicate'; status: string | null };

export async function reserveStripeWebhookEvent(
  conn: WebhookEventConnection,
  input: {
    siteId: number;
    stripeEventId: string;
    eventType: string;
    payloadJson: unknown;
  },
  now = new Date(),
): Promise<StripeWebhookReservation> {
  const inserted = await conn
    .insert(stripeWebhookEvents)
    .values({
      siteId: input.siteId,
      stripeEventId: input.stripeEventId,
      eventType: input.eventType,
      status: 'processing',
      payloadJson: input.payloadJson,
      receivedAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: stripeWebhookEvents.id });

  if (inserted.length > 0) {
    return { action: 'process', id: inserted[0].id };
  }

  // This claim must run in the same transaction as dispatch and finalization.
  // A live transaction keeps its insert/row lock until the domain writes are
  // terminal; a crash rolls everything back. Therefore any *visible*
  // `processing` row is an orphan from an older implementation and is safe to
  // recover without guessing whether a time-based lease owner is still alive.
  const claimed = await conn
    .update(stripeWebhookEvents)
    .set({
      status: 'processing',
      receivedAt: now,
      processedAt: null,
      error: null,
    })
    .where(
      and(
        eq(stripeWebhookEvents.siteId, input.siteId),
        eq(stripeWebhookEvents.stripeEventId, input.stripeEventId),
        or(eq(stripeWebhookEvents.status, 'pending'), eq(stripeWebhookEvents.status, 'processing')),
      ),
    )
    .returning({ id: stripeWebhookEvents.id });

  if (claimed.length > 0) {
    return { action: 'process', id: claimed[0].id };
  }

  const [existing] = await conn
    .select({ status: stripeWebhookEvents.status })
    .from(stripeWebhookEvents)
    .where(
      and(
        eq(stripeWebhookEvents.siteId, input.siteId),
        eq(stripeWebhookEvents.stripeEventId, input.stripeEventId),
      ),
    );

  return { action: 'duplicate', status: existing?.status ?? null };
}

export async function finalizeStripeWebhookEvent(
  conn: WebhookEventConnection,
  siteId: number,
  stripeEventId: string,
  result: {
    status: string;
    error: string | null;
    processedAt?: Date;
  },
): Promise<void> {
  await conn
    .update(stripeWebhookEvents)
    .set({
      status: result.status,
      processedAt: result.processedAt ?? new Date(),
      error: result.error,
    })
    .where(
      and(
        eq(stripeWebhookEvents.siteId, siteId),
        eq(stripeWebhookEvents.stripeEventId, stripeEventId),
      ),
    );
}
