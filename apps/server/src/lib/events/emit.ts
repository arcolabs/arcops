// emitEvent — the single write path into the events subsystem (design §4).
//
// Business code calls emitEvent in the SAME DB transaction as the state change
// that caused the event: the event row + its expanded pending deliveries
// commit atomically with the business write, which is the root of the
// at-least-once guarantee. The runner (runner.ts) delivers asynchronously.
//
// Storm guard (design §11): per (org, event_type) emit cap, default 120/min —
// a bug that self-DoSes by emitting in a loop is dropped + counted, never
// delivered. Deterministic threshold crons are naturally low-frequency.
import { systemDb } from '@/lib/db/tenant';
import type { DBOrTx } from '@/db/types';
import { sites } from '@/db/schema';
import { eq } from 'drizzle-orm';
import {
  emitEventWithDb,
  type EmitInput as CoreEmitInput,
  type EmitResult as CoreEmitResult,
} from './emit-core';

export { newEventUid, newEndpointUid } from './ids';
export type { EmitInput, EmitResult } from './emit-core';

// Insert the event and expand one pending delivery per matching active
// endpoint. Returns null when the storm guard drops the event.
//
// Pool default: wrap emitEventWithDb in a transaction so the outbound_events
// row and its event_deliveries expansion commit atomically with each other.
// Without this, a failure between the two writes (e.g. an FK violation from a
// concurrently-deleted endpoint riding in the batch INSERT) leaves a durable
// orphan outbound_events row with zero deliveries — the runner only drains
// event_deliveries, so no automatic path re-expands it. A caller-supplied
// transaction is used verbatim: it owns the surrounding business write, and
// the event row + deliveries commit atomically with it. Discrimination is by
// reference identity with the systemDb singleton; any non-singleton pool
// introduced later must open its own wrap (or carry a brand) to stay atomic.
export async function emitEvent(
  input: CoreEmitInput,
  db: DBOrTx = systemDb,
): Promise<CoreEmitResult | null> {
  if (db === systemDb) return systemDb.transaction((tx) => emitEventWithDb(input, tx));
  return emitEventWithDb(input, db);
}

// Resolve the org (+ domain for envelopes) that owns a site. Returns null for
// legacy NULL-org sites (pre-M3 rows) — callers skip emitting with a log,
// since org-scoped events cannot be delivered without an org.
export async function resolveSiteOrg(
  siteId: number,
  db: DBOrTx = systemDb,
): Promise<{ orgId: string; domain: string } | null> {
  const [site] = await db
    .select({ orgId: sites.orgId, domain: sites.domain })
    .from(sites)
    .where(eq(sites.id, siteId));
  if (!site?.orgId) return null;
  return { orgId: site.orgId, domain: site.domain };
}

// Convenience for the common site-scoped emit: resolves the org, emits, and
// degrades to a log line (never throws at the business call site) when the
// site has no org yet.
//
// Pool default: resolve + emit inside one transaction so the event row and its
// deliveries commit atomically (see emitEvent). A caller-supplied transaction
// is used verbatim.
export async function emitSiteEvent(
  siteId: number,
  type: string,
  data: Record<string, unknown>,
  db: DBOrTx = systemDb,
  opts: { deliverAfterMs?: number } = {},
): Promise<CoreEmitResult | null> {
  const run = async (handle: DBOrTx): Promise<CoreEmitResult | null> => {
    const org = await resolveSiteOrg(siteId, handle);
    if (!org) {
      console.error(`[events] skip emit type=${type} site=${siteId}: site has no org`);
      return null;
    }
    return emitEvent(
      { orgId: org.orgId, siteId, type, data, deliverAfterMs: opts.deliverAfterMs },
      handle,
    );
  };
  if (db === systemDb) return systemDb.transaction((tx) => run(tx));
  return run(db);
}
