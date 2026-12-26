// Circuit-breaker tests (design §4):
//  - evaluateEndpointDay: the pure per-endpoint day decision
//  - classifyAttemptWindow: the attempt-window day rule (gate round-1 finding
//    #2 — a delivery created on day 1 keeps producing attempts on days 2-3 of
//    the retry sequence; keying the window on created_at made those later
//    attempts invisible, so a consistently failing low-volume endpoint could
//    never accumulate 3 failed days)
//  - runCircuitBreakerChecks: module-level three-day retry simulation over a
//    stateful fake db — counter 1→2→3 across three daily passes, trip on the
//    third, auto_disabled + integration.health.changed emitted.
import { describe, expect, mock, test } from 'bun:test';

import { eventDeliveries, notificationEndpoints } from '@/db/schema';

// ── Stateful fake db ────────────────────────────────────────────────────
// circuit-breaker.ts imports systemDb (= db from @/db/client) transitively;
// @/db/client throws at import without DATABASE_URL. The fake implements
// exactly the query-builder surface runCircuitBreakerChecks uses, over
// in-memory state the scenario mutates between simulated days. The DB-side
// window pre-filter is NOT re-implemented (the fake returns all deliveries
// for the endpoint) — classifyAttemptWindow, the tested source of truth,
// applies the real window rule in JS.
type FakeEndpoint = {
  id: number;
  orgId: string;
  endpointUid: string;
  transport: string;
  name: string;
  status: string;
  consecutiveFailures: number;
};
type FakeDelivery = { status: string; lastAttemptAt: Date | null; createdAt: Date };

const state: { endpoint: FakeEndpoint | null; deliveries: FakeDelivery[] } = {
  endpoint: null,
  deliveries: [],
};
const emitted: Array<{ type: string; data: Record<string, unknown> }> = [];

function resetState(endpoint: FakeEndpoint, deliveries: FakeDelivery[]) {
  state.endpoint = endpoint;
  state.deliveries = deliveries;
  emitted.length = 0;
}

const fakeDb = {
  select(_cols: unknown) {
    return {
      from(table: unknown) {
        return {
          async where(_cond: unknown) {
            if (table === notificationEndpoints) {
              // Mirrors eq(status, 'active').
              return state.endpoint && state.endpoint.status === 'active' ? [state.endpoint] : [];
            }
            if (table === eventDeliveries) return state.deliveries;
            throw new Error('fake db: unexpected table');
          },
        };
      },
    };
  },
  update(table: unknown) {
    return {
      set(patch: Record<string, unknown>) {
        return {
          async where(_cond: unknown) {
            if (table === notificationEndpoints && state.endpoint)
              Object.assign(state.endpoint, patch);
          },
        };
      },
    };
  },
};

mock.module('@/db/client', () => ({ db: fakeDb }));
mock.module('./emit', () => ({
  emitEvent: async (input: { type: string; data: Record<string, unknown> }) => {
    emitted.push(input);
  },
  emitSiteEvent: async () => {},
  resolveSiteOrg: async () => null,
}));

const {
  evaluateEndpointDay,
  classifyAttemptWindow,
  circuitBreakerWindowStart,
  runCircuitBreakerChecks,
  CIRCUIT_BREAKER_THRESHOLD,
} = await import('./circuit-breaker');

describe('evaluateEndpointDay', () => {
  test('any success resets the counter', () => {
    expect(evaluateEndpointDay({ succeeded: 1, failed: 5 }, 2)).toEqual({
      nextCount: 0,
      trip: false,
    });
  });

  test('a fully-failed day increments the counter', () => {
    expect(evaluateEndpointDay({ succeeded: 0, failed: 3 }, 0)).toEqual({
      nextCount: 1,
      trip: false,
    });
    expect(evaluateEndpointDay({ succeeded: 0, failed: 1 }, 1)).toEqual({
      nextCount: 2,
      trip: false,
    });
  });

  test('no deliveries means no signal — counter unchanged', () => {
    expect(evaluateEndpointDay({ succeeded: 0, failed: 0 }, 2)).toEqual({
      nextCount: 2,
      trip: false,
    });
  });

  test('trips at the threshold (3 consecutive fully-failed days)', () => {
    expect(evaluateEndpointDay({ succeeded: 0, failed: 2 }, CIRCUIT_BREAKER_THRESHOLD - 1)).toEqual(
      {
        nextCount: CIRCUIT_BREAKER_THRESHOLD,
        trip: true,
      },
    );
  });

  test('does not trip before the threshold', () => {
    expect(
      evaluateEndpointDay({ succeeded: 0, failed: 9 }, CIRCUIT_BREAKER_THRESHOLD - 2).trip,
    ).toBe(false);
  });
});

describe('classifyAttemptWindow', () => {
  const since = new Date('2026-07-17T05:00:00Z');

  test('a delivery created BEFORE the window still counts via last_attempt_at (the regression)', () => {
    const rows = [
      // Created on day 1, retried (and failed) inside the day-3 window.
      {
        status: 'failed',
        createdAt: new Date('2026-07-15T06:00:00Z'),
        lastAttemptAt: new Date('2026-07-17T09:12:00Z'),
      },
    ];
    expect(classifyAttemptWindow(rows, since)).toEqual({ succeeded: 0, failed: 1 });
  });

  test('pre-0023 rows (last_attempt_at NULL) fall back to created_at', () => {
    const inWindow = [
      { status: 'failed', createdAt: new Date('2026-07-17T06:00:00Z'), lastAttemptAt: null },
    ];
    const outWindow = [
      { status: 'failed', createdAt: new Date('2026-07-15T06:00:00Z'), lastAttemptAt: null },
    ];
    expect(classifyAttemptWindow(inWindow, since)).toEqual({ succeeded: 0, failed: 1 });
    expect(classifyAttemptWindow(outWindow, since)).toEqual({ succeeded: 0, failed: 0 });
  });

  test('stale attempts (last attempt before the window) are no signal', () => {
    const rows = [
      {
        status: 'dead',
        createdAt: new Date('2026-07-10T00:00:00Z'),
        lastAttemptAt: new Date('2026-07-13T00:00:00Z'),
      },
    ];
    expect(classifyAttemptWindow(rows, since)).toEqual({ succeeded: 0, failed: 0 });
  });

  test('succeeded in window beats failures; terminal dead counts as failed', () => {
    const rows = [
      {
        status: 'succeeded',
        createdAt: new Date('2026-07-17T09:00:00Z'),
        lastAttemptAt: new Date('2026-07-17T09:00:00Z'),
      },
      {
        status: 'dead',
        createdAt: new Date('2026-07-15T06:00:00Z'),
        lastAttemptAt: new Date('2026-07-17T10:00:00Z'),
      },
    ];
    expect(classifyAttemptWindow(rows, since)).toEqual({ succeeded: 1, failed: 1 });
  });
});

describe('circuitBreakerWindowStart', () => {
  test('binds the database window as an ISO timestamp string, never a Date object', () => {
    expect(circuitBreakerWindowStart(new Date('2026-08-19T05:00:00Z'))).toBe(
      '2026-08-18T05:00:00.000Z',
    );
  });
});

describe('runCircuitBreakerChecks — three-day retry integration', () => {
  const endpoint: FakeEndpoint = {
    id: 42,
    orgId: 'org_test',
    endpointUid: 'we_cbtest',
    transport: 'webhook',
    name: 'cb-test',
    status: 'active',
    consecutiveFailures: 0,
  };
  const cronAt = (day: string) => new Date(`${day}T05:00:00Z`);

  test('a continuously failing endpoint accumulates 3 failed days and trips', async () => {
    // One delivery created on day 1; the runner's retry sequence keeps its
    // attempts landing on days 1-3 (30s→…→12h→24h→24h, then dead).
    const delivery: FakeDelivery = {
      status: 'failed',
      createdAt: new Date('2026-07-15T06:00:00Z'),
      lastAttemptAt: new Date('2026-07-15T11:12:00Z'), // day-1 attempts done
    };
    resetState({ ...endpoint }, [delivery]);

    // Day-2 pass: day-1 attempts in window -> failed day 1.
    let r = await runCircuitBreakerChecks(cronAt('2026-07-16'));
    expect(state.endpoint!.consecutiveFailures).toBe(1);
    expect(r).toMatchObject({ checked: 1, incremented: 1, tripped: 0 });

    // Runner retried on day 2 (still failing).
    delivery.lastAttemptAt = new Date('2026-07-16T09:12:00Z');
    r = await runCircuitBreakerChecks(cronAt('2026-07-17'));
    expect(state.endpoint!.consecutiveFailures).toBe(2);
    expect(r).toMatchObject({ incremented: 1, tripped: 0 });

    // Runner's final retry on day 3 -> dead.
    delivery.status = 'dead';
    delivery.lastAttemptAt = new Date('2026-07-17T09:12:00Z');
    r = await runCircuitBreakerChecks(cronAt('2026-07-18'));
    expect(r.tripped).toBe(1);
    expect(state.endpoint!.status).toBe('auto_disabled');
    expect(state.endpoint!.consecutiveFailures).toBe(CIRCUIT_BREAKER_THRESHOLD);
    expect(emitted).toHaveLength(1);
    expect(emitted[0].type).toBe('integration.health.changed');
    expect(emitted[0].data).toMatchObject({ endpoint_uid: 'we_cbtest', next_status: 'fail' });

    // Day-4 pass: no longer active -> never checked again.
    r = await runCircuitBreakerChecks(cronAt('2026-07-19'));
    expect(r.checked).toBe(0);
    expect(emitted).toHaveLength(1);
  });

  test('a success on day 3 resets the counter instead of tripping', async () => {
    const delivery: FakeDelivery = {
      status: 'failed',
      createdAt: new Date('2026-07-15T06:00:00Z'),
      lastAttemptAt: new Date('2026-07-15T11:12:00Z'),
    };
    resetState({ ...endpoint }, [delivery]);

    await runCircuitBreakerChecks(cronAt('2026-07-16'));
    delivery.lastAttemptAt = new Date('2026-07-16T09:12:00Z');
    await runCircuitBreakerChecks(cronAt('2026-07-17'));
    expect(state.endpoint!.consecutiveFailures).toBe(2);

    // The day-3 retry finally lands.
    delivery.status = 'succeeded';
    delivery.lastAttemptAt = new Date('2026-07-17T09:12:00Z');
    const r = await runCircuitBreakerChecks(cronAt('2026-07-18'));
    expect(r).toMatchObject({ reset: 1, tripped: 0 });
    expect(state.endpoint!.consecutiveFailures).toBe(0);
    expect(state.endpoint!.status).toBe('active');
    expect(emitted).toHaveLength(0);
  });

  test('a silent endpoint (no attempts in window) keeps its counter', async () => {
    resetState({ ...endpoint, consecutiveFailures: 2 }, [
      {
        status: 'dead',
        createdAt: new Date('2026-07-10T00:00:00Z'),
        lastAttemptAt: new Date('2026-07-12T00:00:00Z'),
      },
    ]);
    const r = await runCircuitBreakerChecks(cronAt('2026-07-18'));
    expect(r).toMatchObject({ checked: 1, incremented: 0, reset: 0, tripped: 0 });
    expect(state.endpoint!.consecutiveFailures).toBe(2);
  });
});
