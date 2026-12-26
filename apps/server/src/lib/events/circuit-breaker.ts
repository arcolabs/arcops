// Circuit breaker (design §4): an endpoint whose deliveries ALL fail for 3
// consecutive days is auto-disabled — status='auto_disabled' + an
// `integration.health.changed` event (which the endpoint itself no longer
// receives, since emit only matches status='active'; the remaining endpoints
// do). Recovery is manual (PATCH / CLI re-enable) — never automatic.
//
// Cadence: a daily cron pass (src/server/cron.ts). The day window counts
// delivery ATTEMPTS in the last 24h — keyed on last_attempt_at (stamped by
// the runner on every attempt), falling back to created_at for rows written
// before migration 0023:
//   - any succeeded            -> counter resets to 0 (the runner also resets
//                                 immediately on each successful delivery)
//   - none succeeded, ≥1 failed -> consecutive_failures += 1; at 3 the
//                                 endpoint trips
//   - no attempts at all        -> no signal; counter unchanged (a silent
//                                 endpoint is not a failing one)
// Why attempt-keyed (gate round-1 finding #2): the retry sequence
// (30s→…→24h×2) spans ~3 days, so a delivery created on day 1 keeps making
// attempts on days 2-3. Keying the window on created_at made those later
// attempts invisible — a consistently failing low-volume endpoint could
// never accumulate 3 failed days. 'failed' rows still mid-retry count as
// failures for the day — the endpoint is demonstrably down; a later
// successful retry resets the counter via the runner's success path, so a
// transient blip cannot accumulate.
import { and, eq, gte, sql } from 'drizzle-orm';

import { systemDb as db } from '@/lib/db/tenant';
import { eventDeliveries, notificationEndpoints } from '@/db/schema';
import { emitEvent } from './emit';

export const CIRCUIT_BREAKER_THRESHOLD = 3;

export type DayOutcome = { succeeded: number; failed: number };

// Pure decision for one endpoint's day — unit-tested without a DB.
export function evaluateEndpointDay(
  outcome: DayOutcome,
  consecutiveFailures: number,
  threshold: number = CIRCUIT_BREAKER_THRESHOLD,
): { nextCount: number; trip: boolean } {
  if (outcome.succeeded > 0) return { nextCount: 0, trip: false };
  if (outcome.failed > 0) {
    const nextCount = consecutiveFailures + 1;
    return { nextCount, trip: nextCount >= threshold };
  }
  return { nextCount: consecutiveFailures, trip: false };
}

export type DeliveryAttemptRow = {
  status: string;
  lastAttemptAt: Date | null;
  createdAt: Date;
};

export function circuitBreakerWindowStart(now: Date): string {
  return new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
}

// The day-window rule, pure and unit-tested: a row belongs to the window
// when its LAST ATTEMPT (fallback: creation) happened at/after `since`.
// Attempted-but-not-succeeded rows count as failures regardless of their
// current state (pending re-claim after a crash, failed mid-retry, dead).
export function classifyAttemptWindow(rows: DeliveryAttemptRow[], since: Date): DayOutcome {
  const outcome: DayOutcome = { succeeded: 0, failed: 0 };
  for (const row of rows) {
    const attemptAt = row.lastAttemptAt ?? row.createdAt;
    if (attemptAt < since) continue;
    if (row.status === 'succeeded') outcome.succeeded += 1;
    else outcome.failed += 1;
  }
  return outcome;
}

export type CircuitBreakerResult = {
  checked: number;
  incremented: number;
  reset: number;
  tripped: number;
};

export async function runCircuitBreakerChecks(
  now: Date = new Date(),
): Promise<CircuitBreakerResult> {
  const result: CircuitBreakerResult = { checked: 0, incremented: 0, reset: 0, tripped: 0 };
  const since = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const sinceSql = circuitBreakerWindowStart(now);

  const endpoints = await db
    .select({
      id: notificationEndpoints.id,
      orgId: notificationEndpoints.orgId,
      endpointUid: notificationEndpoints.endpointUid,
      transport: notificationEndpoints.transport,
      name: notificationEndpoints.name,
      consecutiveFailures: notificationEndpoints.consecutiveFailures,
    })
    .from(notificationEndpoints)
    .where(eq(notificationEndpoints.status, 'active'));

  for (const ep of endpoints) {
    result.checked += 1;
    // DB-side pre-filter on the same attempt-window rule (bounds the scan to
    // 24h); classifyAttemptWindow re-applies it exactly in JS — the JS rule
    // is the tested source of truth.
    const rows = await db
      .select({
        status: eventDeliveries.status,
        lastAttemptAt: eventDeliveries.lastAttemptAt,
        createdAt: eventDeliveries.createdAt,
      })
      .from(eventDeliveries)
      .where(
        and(
          eq(eventDeliveries.endpointId, ep.id),
          gte(
            sql`coalesce(${eventDeliveries.lastAttemptAt}, ${eventDeliveries.createdAt})`,
            sql`${sinceSql}::timestamptz`,
          ),
        ),
      );
    const outcome = classifyAttemptWindow(rows, since);

    const decision = evaluateEndpointDay(outcome, ep.consecutiveFailures);
    if (decision.nextCount === ep.consecutiveFailures) continue; // no signal

    if (!decision.trip) {
      await db
        .update(notificationEndpoints)
        .set({ consecutiveFailures: decision.nextCount })
        .where(eq(notificationEndpoints.id, ep.id));
      if (decision.nextCount === 0) result.reset += 1;
      else result.incremented += 1;
      continue;
    }

    // Trip: disable first, then emit — emitEvent only matches status='active'
    // endpoints, so the just-disabled endpoint never receives its own
    // health.changed event (design §4: the event goes to the OTHER endpoints).
    await db
      .update(notificationEndpoints)
      .set({ status: 'auto_disabled', consecutiveFailures: decision.nextCount, updatedAt: now })
      .where(eq(notificationEndpoints.id, ep.id));
    result.tripped += 1;
    console.error(
      `[events] circuit breaker tripped: endpoint=${ep.endpointUid} transport=${ep.transport} — auto_disabled after ${decision.nextCount} consecutive fully-failed days`,
    );
    await emitEvent({
      orgId: ep.orgId,
      siteId: null,
      type: 'integration.health.changed',
      data: {
        provider: ep.transport,
        endpoint_uid: ep.endpointUid,
        endpoint_name: ep.name,
        prev_status: 'ok',
        next_status: 'fail',
        error: `auto_disabled: ${decision.nextCount} consecutive fully-failed days`,
      },
    });
  }

  return result;
}
