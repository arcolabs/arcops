// src/lib/db/server-events.ts
// Domain module for token-authenticated server events (TenantDB facade verb
// ingestServerEvents). Writes product-side conversion facts (pack_purchased,
// subscription_started, ...) into the same events table the tracker writes,
// with a durable per-site idempotency receipt in the same transaction.

import { and, desc, eq, sql } from 'drizzle-orm';
import {
  events,
  productUsers,
  productUserVisitors,
  serverEventReceipts,
  sessions,
} from '@/db/schema';
import {
  acquireProductIdentityLock,
  resolveEventIdentity,
  upsertProductIdentity,
} from '@/lib/growth/identity';
import {
  syntheticSessionId,
  syntheticVisitorId,
  type NormalizedServerEvent,
  type ServerEventAttribution,
  type ServerEventResult,
} from '@/lib/server-events/contracts';
import { TenantError, translateSchemaDrift, type TenantScope } from './internal';

export class ServerEventsError extends Error {
  constructor(
    public readonly code: 'idempotency_conflict' | 'session_conflict',
    public readonly httpStatus: number,
    message: string,
    public readonly detail: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ServerEventsError';
  }
}

type Coordinates = {
  visitorId: string;
  sessionId: string;
  attribution: ServerEventAttribution;
  // Only caller-supplied or tracker-resolved ids are real; synthetic 'srv:'
  // ids must never be linked to a product user as if they were visitors.
  realVisitor: boolean;
  realSession: boolean;
};

// Stitch an event to the tracker graph without fabricating a sessions row.
//   1. A known session_id fixes the visitor (and must agree with visitor_id).
//   2. Else a supplied visitor_id is used verbatim; its latest tracker
//      session is borrowed when no session_id was sent.
//   3. Else the product user's most recently linked tracker visitor.
//   4. Else stable synthetic 'srv:' coordinates.
// A supplied but not-yet-seen session_id is kept verbatim: events.session_id
// has no FK, and joins resolve it once the tracker session lands.
async function resolveCoordinates(
  tx: any,
  siteId: number,
  event: NormalizedServerEvent,
): Promise<Coordinates> {
  let visitorId = event.visitor_id ?? null;
  let sessionId = event.session_id ?? null;

  if (sessionId) {
    const [row] = await tx
      .select({ siteId: sessions.siteId, visitorId: sessions.visitorId })
      .from(sessions)
      .where(eq(sessions.id, sessionId))
      .limit(1);
    if (row) {
      if (row.siteId !== siteId || (visitorId != null && row.visitorId !== visitorId)) {
        throw new ServerEventsError(
          'session_conflict',
          409,
          'session_id belongs to a different site or visitor.',
          { idempotency_key: event.idempotency_key },
        );
      }
      return {
        visitorId: row.visitorId,
        sessionId,
        attribution: 'session',
        realVisitor: true,
        realSession: true,
      };
    }
  }

  let attribution: ServerEventAttribution | null = visitorId ? 'visitor' : null;
  if (!visitorId && event.user_id) {
    const [linked] = await tx
      .select({ visitorId: productUserVisitors.visitorId })
      .from(productUserVisitors)
      .innerJoin(
        productUsers,
        and(
          eq(productUsers.siteId, productUserVisitors.siteId),
          eq(productUsers.id, productUserVisitors.productUserId),
        ),
      )
      .where(
        and(eq(productUserVisitors.siteId, siteId), eq(productUsers.externalId, event.user_id)),
      )
      .orderBy(desc(productUserVisitors.lastSeenAt))
      .limit(1);
    if (linked) {
      visitorId = linked.visitorId;
      attribution = 'product_user';
    }
  }

  if (!visitorId) {
    return {
      visitorId: syntheticVisitorId(event),
      sessionId: sessionId ?? syntheticSessionId(event),
      attribution: 'synthetic',
      realVisitor: false,
      realSession: sessionId != null,
    };
  }

  if (!sessionId) {
    const [latest] = await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(eq(sessions.siteId, siteId), eq(sessions.visitorId, visitorId)))
      .orderBy(desc(sessions.startedAt))
      .limit(1);
    sessionId = latest?.id ?? null;
  }

  return {
    visitorId,
    sessionId: sessionId ?? syntheticSessionId(event),
    attribution: attribution ?? 'visitor',
    realVisitor: true,
    realSession: sessionId != null,
  };
}

async function duplicateResult(
  tx: any,
  receipt: typeof serverEventReceipts.$inferSelect,
): Promise<ServerEventResult> {
  const [stored] = receipt.eventId
    ? await tx
        .select({
          visitorId: events.visitorId,
          sessionId: events.sessionId,
          productUserId: events.productUserId,
        })
        .from(events)
        .where(and(eq(events.siteId, receipt.siteId), eq(events.id, receipt.eventId)))
        .limit(1)
    : [];
  return {
    idempotency_key: receipt.idempotencyKey,
    status: 'duplicate',
    event_id: receipt.eventId,
    name: receipt.eventName,
    visitor_id: stored?.visitorId ?? '',
    session_id: stored?.sessionId ?? '',
    attribution: receipt.attribution as ServerEventAttribution,
    product_user_linked: stored?.productUserId != null,
  };
}

// All-or-nothing: a request either records every new event (and reports the
// already-recorded ones as duplicates) or, on any conflict, writes nothing.
export async function ingestServerEvents(
  ctx: TenantScope,
  siteId: number,
  items: NormalizedServerEvent[],
  opts: { apiKeyId: string | null },
): Promise<{ created: number; duplicates: number; results: ServerEventResult[] }> {
  await ctx.assertSiteInOrg(siteId);
  try {
    return await ctx.db.transaction(async (tx) => {
      // Global identity lock order (sites FOR KEY SHARE, then the per-site
      // advisory lock) taken once up front. It serializes server-event writes
      // per site, which makes the receipt check-then-insert below race-free
      // and rules out lock-order deadlocks between concurrent batches.
      // Re-check ownership under a row lock that conflicts with a concurrent
      // site move (FOR SHARE blocks any UPDATE of the sites row), so a site
      // moved after the pre-check can never receive this org's events.
      const owned = (await tx.execute(
        sql`SELECT id FROM sites WHERE id = ${siteId} AND org_id = ${ctx.orgId} FOR SHARE`,
      )) as unknown as Array<{ id: number }>;
      if (owned.length !== 1) throw new TenantError(404, 'not_found', 'Site not found.');
      await acquireProductIdentityLock(tx, siteId, ctx.orgId);

      const results: ServerEventResult[] = [];
      let created = 0;
      let duplicates = 0;
      for (const event of items) {
        const [receipt] = await tx
          .select()
          .from(serverEventReceipts)
          .where(
            and(
              eq(serverEventReceipts.siteId, siteId),
              eq(serverEventReceipts.idempotencyKey, event.idempotency_key),
            ),
          )
          .limit(1);
        if (receipt) {
          if (receipt.fingerprint !== event.fingerprint) {
            throw new ServerEventsError(
              'idempotency_conflict',
              409,
              'idempotency_key was already used for a different event.',
              { idempotency_key: event.idempotency_key },
            );
          }
          results.push(await duplicateResult(tx, receipt));
          duplicates += 1;
          continue;
        }

        const coords = await resolveCoordinates(tx, siteId, event);

        let productUserId: number | null = null;
        let productAccountId: number | null = null;
        if (event.user_id || event.account_id) {
          await upsertProductIdentity(
            tx,
            siteId,
            {
              user: event.user_id ? { id: event.user_id } : undefined,
              account: event.account_id ? { id: event.account_id } : undefined,
              visitor_id: coords.realVisitor ? coords.visitorId : undefined,
              session_id: coords.realSession ? coords.sessionId : undefined,
            },
            // Trusted (server credential) but id-only: descriptive fields are
            // untouched, and a Stripe link stays the identity endpoint's job.
            { trusted: true, allowStripeLink: false },
          );
          ({ productUserId, productAccountId } = await resolveEventIdentity(tx, siteId, {
            visitorId: coords.visitorId,
            userExternalId: event.user_id,
            accountExternalId: event.account_id,
          }));
        } else if (coords.realVisitor) {
          ({ productUserId, productAccountId } = await resolveEventIdentity(tx, siteId, {
            visitorId: coords.visitorId,
          }));
        }

        const [inserted] = await tx
          .insert(events)
          .values({
            siteId,
            sessionId: coords.sessionId,
            visitorId: coords.visitorId,
            productUserId,
            productAccountId,
            name: event.name,
            props: event.props ?? null,
            pathname: null,
            timestamp: event.occurredAt,
          })
          .returning({ id: events.id });

        await tx.insert(serverEventReceipts).values({
          siteId,
          idempotencyKey: event.idempotency_key,
          fingerprint: event.fingerprint,
          eventId: inserted.id,
          eventName: event.name,
          attribution: coords.attribution,
          apiKeyId: opts.apiKeyId,
        });

        results.push({
          idempotency_key: event.idempotency_key,
          status: 'created',
          event_id: inserted.id,
          name: event.name,
          visitor_id: coords.visitorId,
          session_id: coords.sessionId,
          attribution: coords.attribution,
          product_user_linked: productUserId != null,
        });
        created += 1;
      }
      return { created, duplicates, results };
    });
  } catch (err: any) {
    if (err instanceof ServerEventsError || err instanceof TenantError) throw err;
    translateSchemaDrift(err);
  }
}
