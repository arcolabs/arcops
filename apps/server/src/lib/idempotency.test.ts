// Unit tests for the idempotency reserve/replay state machine (C1 / KEH-116).
//
// This is the server repo's first test file. The reserve/replay logic in
// `idempotency.ts` is deliberately pure (no `db` import), so we exercise it
// against an in-memory FakeStore - no DATABASE_URL, no network. The four
// branches required by the brief (run / replay / conflict / in_progress) plus
// the stale-reclaim sub-case and fingerprint stability are covered here.
import { describe, it, expect } from 'bun:test';
import {
  reserveIdempotency,
  runIdempotent,
  fingerprintIdempotency,
  canonicalJson,
  IN_PROGRESS_TTL_SEC,
  RETENTION_SEC,
  type IdempotencyStore,
  type IdempotencyRecord,
} from '@/lib/idempotency';
import { ApiError } from '@/lib/api-error';

// In-memory IdempotencyStore. `seed` lets a test pre-place a row (with a
// controlled createdAt) to exercise the conflict / replay / stale branches.
class FakeStore implements IdempotencyStore {
  rows = new Map<string, IdempotencyRecord>();
  private nextId = 1;
  private keyOf(siteId: number, key: string) {
    return `${siteId}:${key}`;
  }

  async tryInsert(args: Parameters<IdempotencyStore['tryInsert']>[0]) {
    const k = this.keyOf(args.siteId, args.key);
    if (this.rows.has(k)) return null;
    const row: IdempotencyRecord = {
      id: this.nextId++,
      siteId: args.siteId,
      key: args.key,
      fingerprint: args.fingerprint,
      status: 'in_progress',
      responseStatus: null,
      responseBody: null,
      createdAt: new Date(),
      expiresAt: args.expiresAt,
    };
    this.rows.set(k, row);
    return row;
  }
  async find(siteId: number, key: string) {
    return this.rows.get(this.keyOf(siteId, key)) ?? null;
  }
  async reclaim(
    id: number,
    args: Parameters<IdempotencyStore['reclaim']>[1],
  ): Promise<IdempotencyRecord | null> {
    // Models the Drizzle store's atomic conditional UPDATE: win ONLY if the row
    // is still in_progress AND its createdAt is past the TTL. Single-threaded
    // JS can't truly race, but the conditional is what makes the exclusive
    // re-own correct (and what the Drizzle WHERE enforces under real concurrency).
    const staleAt = new Date(args.now.getTime() - IN_PROGRESS_TTL_SEC * 1000);
    for (const r of this.rows.values()) {
      if (r.id === id) {
        if (r.status === 'in_progress' && r.createdAt < staleAt) {
          r.fingerprint = args.fingerprint;
          r.status = 'in_progress';
          r.responseStatus = null;
          r.responseBody = null;
          r.createdAt = args.now;
          r.expiresAt = args.expiresAt;
          return r;
        }
        return null;
      }
    }
    return null;
  }
  async commit(id: number, result: { status: number; body: unknown }) {
    // Mirrors the Drizzle store's conditional UPDATE: only commit if the row is
    // still in_progress, so a late commit by a prior owner cannot clobber an
    // already-done result. First commit wins, then stable. The unconditional
    // shape (update on id alone) is the bug; the fake models the fixed shape.
    for (const r of this.rows.values()) {
      if (r.id === id && r.status === 'in_progress') {
        r.status = 'done';
        r.responseStatus = result.status;
        r.responseBody = result.body;
      }
    }
  }
  seed(row: Partial<IdempotencyRecord> & { siteId: number; key: string }): IdempotencyRecord {
    const k = this.keyOf(row.siteId, row.key);
    const full: IdempotencyRecord = {
      id: row.id ?? this.nextId++,
      siteId: row.siteId,
      key: row.key,
      fingerprint: row.fingerprint ?? 'fp-A',
      status: row.status ?? 'in_progress',
      responseStatus: row.responseStatus ?? null,
      responseBody: row.responseBody ?? null,
      createdAt: row.createdAt ?? new Date(),
      expiresAt: row.expiresAt ?? new Date(Date.now() + RETENTION_SEC * 1000),
    };
    this.rows.set(k, full);
    return full;
  }
}

// A FakeStore whose `reclaim` simulates the original owner completing
// mid-reclaim: the conditional UPDATE loses (the row just flipped to done), so
// reclaim returns null and reserveIdempotency must re-read -> done -> replay.
// This models the race the re-read-after-reclaim path exists to handle.
class CompletingFakeStore extends FakeStore {
  async reclaim(
    id: number,
    args: Parameters<IdempotencyStore['reclaim']>[1],
  ): Promise<IdempotencyRecord | null> {
    for (const r of this.rows.values()) {
      if (r.id === id) {
        r.status = 'done';
        r.responseStatus = r.responseStatus ?? 200;
        r.responseBody = r.responseBody ?? { ok: true };
      }
    }
    return null;
  }
}

const SITE = 42;
const KEY = 'arcops-draft-42-7';
const FP = 'fp-A';
const now = new Date('2026-07-16T12:00:00Z');

async function captureThrow(fn: () => Promise<unknown>): Promise<ApiError> {
  try {
    await fn();
    throw new Error('expected the call to throw');
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError);
    return e as ApiError;
  }
}

describe('reserveIdempotency', () => {
  it('run: a fresh key reserves and returns run', async () => {
    const store = new FakeStore();
    const out = await reserveIdempotency(store, { siteId: SITE, key: KEY, fingerprint: FP, now });
    expect(out.kind).toBe('run');
    if (out.kind !== 'run') return;
    expect(out.recordId).toBe(1);
    // The row is in_progress, awaiting commit.
    const row = await store.find(SITE, KEY);
    expect(row?.status).toBe('in_progress');
    expect(row?.fingerprint).toBe(FP);
  });

  it('replay: a done row with matching fingerprint replays the stored result', async () => {
    const store = new FakeStore();
    store.seed({
      siteId: SITE,
      key: KEY,
      fingerprint: FP,
      status: 'done',
      responseStatus: 200,
      responseBody: { messageId: 99 },
      createdAt: now,
    });
    const out = await reserveIdempotency(store, { siteId: SITE, key: KEY, fingerprint: FP, now });
    expect(out).toEqual({ kind: 'replay', responseStatus: 200, responseBody: { messageId: 99 } });
  });

  it("conflict: same key with a different fingerprint returns conflict (the brief's key-conflict branch)", async () => {
    const store = new FakeStore();
    store.seed({ siteId: SITE, key: KEY, fingerprint: FP, status: 'in_progress', createdAt: now });
    const out = await reserveIdempotency(store, {
      siteId: SITE,
      key: KEY,
      fingerprint: 'fp-DIFFERENT',
      now,
    });
    expect(out).toEqual({ kind: 'conflict' });
  });

  it('in_progress: a fresh in_progress row returns 409 with a retry-after', async () => {
    const store = new FakeStore();
    // Created 30s ago - well within the 5-min TTL.
    const createdAt = new Date(now.getTime() - 30 * 1000);
    store.seed({ siteId: SITE, key: KEY, fingerprint: FP, status: 'in_progress', createdAt });
    const out = await reserveIdempotency(store, { siteId: SITE, key: KEY, fingerprint: FP, now });
    expect(out.kind).toBe('in_progress');
    if (out.kind !== 'in_progress') return;
    // ~4.5 min remaining, clamped to >=1.
    expect(out.retryAfterSec).toBeGreaterThan(0);
    expect(out.retryAfterSec).toBeLessThanOrEqual(IN_PROGRESS_TTL_SEC);
  });

  it('stale: an in_progress row older than the TTL is reclaimed and re-run', async () => {
    const store = new FakeStore();
    // Created beyond the TTL - the predecessor is presumed dead.
    const createdAt = new Date(now.getTime() - (IN_PROGRESS_TTL_SEC + 60) * 1000);
    const seeded = store.seed({
      siteId: SITE,
      key: KEY,
      fingerprint: FP,
      status: 'in_progress',
      createdAt,
    });
    const out = await reserveIdempotency(store, { siteId: SITE, key: KEY, fingerprint: FP, now });
    expect(out.kind).toBe('run');
    if (out.kind !== 'run') return;
    // reclaim re-owns the SAME row (id preserved), not a new insert.
    expect(out.recordId).toBe(seeded.id);
    const row = await store.find(SITE, KEY);
    expect(row?.status).toBe('in_progress');
  });

  it('atomic re-own: a second stale caller does NOT win (no concurrent double-run)', async () => {
    // The Gate fix: stale re-own is an exclusive atomic conditional. After one
    // caller wins (resetting createdAt to now), a second caller with the same
    // key sees a FRESH in_progress row -> 409, never a second run. Under real
    // concurrency the Postgres row lock + WHERE clause enforce this; the fake
    // store models the same conditional.
    const store = new FakeStore();
    const createdAt = new Date(now.getTime() - (IN_PROGRESS_TTL_SEC + 60) * 1000);
    store.seed({ siteId: SITE, key: KEY, fingerprint: FP, status: 'in_progress', createdAt });

    const first = await reserveIdempotency(store, { siteId: SITE, key: KEY, fingerprint: FP, now });
    expect(first.kind).toBe('run');

    // Same `now`: the row is now re-owned with createdAt=now (fresh), so the
    // second caller's age check is < TTL -> 409 in_progress, NOT run.
    const second = await reserveIdempotency(store, {
      siteId: SITE,
      key: KEY,
      fingerprint: FP,
      now,
    });
    expect(second.kind).toBe('in_progress');
  });

  it('lost reclaim -> replay: if the original completed mid-reclaim, the loser replays (no spurious 409)', async () => {
    // The original owner is in_progress+stale when we read it, but completes
    // exactly as we try to reclaim. reclaim's WHERE (status='in_progress')
    // loses; reserveIdempotency re-reads and finds done -> replay. Without the
    // re-read this would spuriously 409.
    const store = new CompletingFakeStore();
    const createdAt = new Date(now.getTime() - (IN_PROGRESS_TTL_SEC + 60) * 1000);
    store.seed({
      siteId: SITE,
      key: KEY,
      fingerprint: FP,
      status: 'in_progress',
      createdAt,
      responseStatus: 200,
      responseBody: { ok: true, messageId: 9 },
    });
    const out = await reserveIdempotency(store, { siteId: SITE, key: KEY, fingerprint: FP, now });
    expect(out).toEqual({
      kind: 'replay',
      responseStatus: 200,
      responseBody: { ok: true, messageId: 9 },
    });
  });

  it('run then replay: a committed row makes the second reserve replay', async () => {
    const store = new FakeStore();
    const first = await reserveIdempotency(store, { siteId: SITE, key: KEY, fingerprint: FP, now });
    expect(first.kind).toBe('run');
    if (first.kind !== 'run') return;
    await store.commit(first.recordId, { status: 200, body: { ok: true, messageId: 5 } });
    const second = await reserveIdempotency(store, {
      siteId: SITE,
      key: KEY,
      fingerprint: FP,
      now,
    });
    expect(second).toEqual({
      kind: 'replay',
      responseStatus: 200,
      responseBody: { ok: true, messageId: 5 },
    });
  });
});

describe('IdempotencyStore.commit guard (replay stability)', () => {
  // Regression tests for the late-commit-overwrite bug: an unconditional
  // `commit` (UPDATE ... WHERE id = $1 with no status guard) let a slow first
  // owner whose handler outlived IN_PROGRESS_TTL_SEC clobber the row AFTER a
  // retry re-owned and committed it. Two retries of the same key could then
  // replay DIFFERENT responses. The fix makes `commit` conditional on the row
  // still being `in_progress` (first commit wins, then stable). These tests
  // exercise the fake, which mirrors the Drizzle store's guarded shape.

  it('a late commit on an already-done row is a no-op (first commit wins)', async () => {
    // The core replay-stability guarantee. Owner A commits resultA; owner B
    // (a stale first owner whose handler outlived the TTL) finishes later and
    // calls commitIdempotency on the SAME recordId with resultB. The committed
    // resultA must remain - the late commit does not overwrite.
    const store = new FakeStore();
    const row = store.seed({
      siteId: SITE,
      key: KEY,
      fingerprint: FP,
      status: 'in_progress',
      createdAt: now,
    });
    await store.commit(row.id, { status: 200, body: { messageId: 'A' } });
    await store.commit(row.id, { status: 200, body: { messageId: 'B' } });
    const after = await store.find(SITE, KEY);
    expect(after?.status).toBe('done');
    expect(after?.responseBody).toEqual({ messageId: 'A' });
    expect(after?.responseStatus).toBe(200);
  });

  it('late commit after re-own: prior owner commits first, re-owner late commit is a no-op', async () => {
    // Re-own-in-place: owner A reserved long ago and its handler is still
    // running (slow, past TTL). Owner B re-owns the SAME id via reclaim and
    // runs. Owner A commits first (the row is in_progress under B's re-own, so
    // A's commit passes the status guard). Owner B's later commit lands on a
    // done row -> no-op. Subsequent retries replay A's result (stable within
    // the incident). A's row is seeded with a controlled past-TTL createdAt (the
    // FakeStore's tryInsert uses real new Date(), so a second reserve would
    // otherwise not see the row as stale).
    const store = new FakeStore();
    const aRow = store.seed({
      siteId: SITE,
      key: KEY,
      fingerprint: FP,
      status: 'in_progress',
      createdAt: new Date(now.getTime() - (IN_PROGRESS_TTL_SEC + 60) * 1000),
    });
    // Owner B: same key, `now` is past the TTL -> re-own the SAME row in place.
    const b = await reserveIdempotency(store, { siteId: SITE, key: KEY, fingerprint: FP, now });
    expect(b.kind).toBe('run');
    if (b.kind !== 'run') return;
    expect(b.recordId).toBe(aRow.id); // re-own in place: both owners hold the same recordId

    await store.commit(aRow.id, { status: 200, body: { messageId: 'A' } });
    await store.commit(b.recordId, { status: 200, body: { messageId: 'B' } });

    const replay = await reserveIdempotency(store, {
      siteId: SITE,
      key: KEY,
      fingerprint: FP,
      now,
    });
    expect(replay).toEqual({
      kind: 'replay',
      responseStatus: 200,
      responseBody: { messageId: 'A' }, // first commit wins, stable
    });
  });

  it('late commit after re-own: re-owner commits first, prior owner late commit is a no-op', async () => {
    // Same re-own-in-place setup, but the re-owner (B) commits FIRST. The prior
    // owner (A) is the slow one whose late commit must not clobber B's done
    // result. The fix does NOT pick the non-stale owner; it only makes the
    // first commit stable - whichever commits first is replayed.
    const store = new FakeStore();
    const aRow = store.seed({
      siteId: SITE,
      key: KEY,
      fingerprint: FP,
      status: 'in_progress',
      createdAt: new Date(now.getTime() - (IN_PROGRESS_TTL_SEC + 60) * 1000),
    });
    const b = await reserveIdempotency(store, { siteId: SITE, key: KEY, fingerprint: FP, now });
    expect(b.kind).toBe('run');
    if (b.kind !== 'run') return;
    expect(b.recordId).toBe(aRow.id);

    await store.commit(b.recordId, { status: 202, body: { messageId: 'B' } });
    await store.commit(aRow.id, { status: 200, body: { messageId: 'A' } });

    const replay = await reserveIdempotency(store, {
      siteId: SITE,
      key: KEY,
      fingerprint: FP,
      now,
    });
    expect(replay).toEqual({
      kind: 'replay',
      responseStatus: 202,
      responseBody: { messageId: 'B' }, // first commit (B) wins, A's late commit is a no-op
    });
  });
});

describe('runIdempotent', () => {
  it('runs and commits on a fresh key, returning the result', async () => {
    const store = new FakeStore();
    let ran = 0;
    const result = await runIdempotent(store, {
      siteId: SITE,
      key: KEY,
      fingerprint: FP,
      now,
      run: async () => {
        ran++;
        return { status: 200, body: { messageId: 1 } };
      },
    });
    expect(ran).toBe(1);
    expect(result).toEqual({ status: 200, body: { messageId: 1 } });
    const row = await store.find(SITE, KEY);
    expect(row?.status).toBe('done');
    expect(row?.responseBody).toEqual({ messageId: 1 });
  });

  it('replays the stored result WITHOUT re-running on a duplicate key', async () => {
    const store = new FakeStore();
    let ran = 0;
    const run = async () => {
      ran++;
      return { status: 200, body: { messageId: 1 } };
    };
    await runIdempotent(store, { siteId: SITE, key: KEY, fingerprint: FP, now, run });
    // Second call with the same key+payload MUST NOT run again.
    const result = await runIdempotent(store, {
      siteId: SITE,
      key: KEY,
      fingerprint: FP,
      now,
      run,
    });
    expect(ran).toBe(1);
    expect(result).toEqual({ status: 200, body: { messageId: 1 } });
  });

  it('a stale prior owner s late commit does not clobber the committed replay result', async () => {
    // End-to-end through runIdempotent: a prior owner reserved long ago and is
    // still running (slow, past TTL). A retry re-owns the SAME row in place,
    // runs, and commits its result. The prior owner's handler then completes
    // and commits the SAME recordId (re-own-in-place left both owners holding
    // it). The status guard makes that late commit a no-op, so a subsequent
    // duplicate key replays the committed result - NOT the late result, and it
    // does NOT re-run. This is the replay-stability contract the bug violated.
    const store = new FakeStore();
    const prior = store.seed({
      siteId: SITE,
      key: KEY,
      fingerprint: FP,
      status: 'in_progress',
      createdAt: new Date(now.getTime() - (IN_PROGRESS_TTL_SEC + 60) * 1000),
    });

    // The retry re-owns and runs + commits its result.
    let firstRan = 0;
    const first = await runIdempotent(store, {
      siteId: SITE,
      key: KEY,
      fingerprint: FP,
      now,
      run: async () => {
        firstRan++;
        return { status: 202, body: { messageId: 'R' } };
      },
    });
    expect(firstRan).toBe(1);
    expect(first).toEqual({ status: 202, body: { messageId: 'R' } });

    // The prior owner's slow handler finally completes and commits the SAME
    // recordId late. With the status guard this is a no-op.
    await store.commit(prior.id, { status: 200, body: { messageId: 'STALE' } });

    // A duplicate key replays the committed result (R) and does NOT re-run.
    let secondRan = 0;
    const replay = await runIdempotent(store, {
      siteId: SITE,
      key: KEY,
      fingerprint: FP,
      now,
      run: async () => {
        secondRan++;
        return { status: 500, body: { shouldNotRun: true } };
      },
    });
    expect(secondRan).toBe(0);
    expect(replay).toEqual({ status: 202, body: { messageId: 'R' } });
  });

  it('throws idempotency_conflict (409) when a key is reused with a different body', async () => {
    const store = new FakeStore();
    await runIdempotent(store, {
      siteId: SITE,
      key: KEY,
      fingerprint: FP,
      now,
      run: async () => ({ status: 200, body: { messageId: 1 } }),
    });
    const err = await captureThrow(() =>
      runIdempotent(store, {
        siteId: SITE,
        key: KEY,
        fingerprint: 'fp-DIFFERENT',
        now,
        run: async () => ({ status: 200, body: { messageId: 2 } }),
      }),
    );
    expect(err.code).toBe('idempotency_conflict');
    expect(err.httpStatus).toBe(409);
    expect(err.detail).toEqual({ key: KEY });
  });

  it('throws idempotency_in_progress (409) with a Retry-After header when in flight', async () => {
    const store = new FakeStore();
    // Seed a fresh in_progress row (a concurrent predecessor). `now` is injected
    // through runIdempotent so the age check is deterministic - this is the fix
    // for the "turns red 5 min later" timing bomb (real new Date() vs a fixed
    // createdAt would drift past the TTL as wall-clock advances).
    const createdAt = new Date(now.getTime() - 10 * 1000);
    store.seed({ siteId: SITE, key: KEY, fingerprint: FP, status: 'in_progress', createdAt });
    let ran = 0;
    const err = await captureThrow(() =>
      runIdempotent(store, {
        siteId: SITE,
        key: KEY,
        fingerprint: FP,
        now,
        run: async () => {
          ran++;
          return { status: 200, body: {} };
        },
      }),
    );
    expect(err.code).toBe('idempotency_in_progress');
    expect(err.httpStatus).toBe(409);
    expect(err.headers?.['Retry-After']).toBeTruthy();
    expect(ran).toBe(0); // must not have run the side effect
  });

  it('passes through (runs, no reservation) when no key is present', async () => {
    const store = new FakeStore();
    let ran = 0;
    const result = await runIdempotent(store, {
      siteId: SITE,
      key: undefined,
      fingerprint: FP,
      now,
      run: async () => {
        ran++;
        return { status: 200, body: { messageId: 1 } };
      },
    });
    expect(ran).toBe(1);
    expect(result).toEqual({ status: 200, body: { messageId: 1 } });
    // No record should have been reserved.
    expect(await store.find(SITE, KEY)).toBeNull();
  });

  it('does NOT commit when run throws (side effect may have partially happened)', async () => {
    const store = new FakeStore();
    let ran = 0;
    await expect(async () =>
      runIdempotent(store, {
        siteId: SITE,
        key: KEY,
        fingerprint: FP,
        now,
        run: async () => {
          ran++;
          throw new Error('cf_send_failed: boom');
        },
      }),
    ).toThrow();
    expect(ran).toBe(1);
    const row = await store.find(SITE, KEY);
    // Stays in_progress (not done) so a fast retry backs off rather than replay
    // a potentially-unrepeatable error.
    expect(row?.status).toBe('in_progress');
    expect(row?.responseStatus).toBeNull();
  });
});

describe('fingerprintIdempotency', () => {
  const base = { method: 'POST', path: '/api/sites/42/inbox/send' };

  it('is stable across object key order in the payload', () => {
    const a = fingerprintIdempotency({
      ...base,
      payload: { to: ['a@x'], subject: 's', body: 'b' },
    });
    const b = fingerprintIdempotency({
      ...base,
      payload: { body: 'b', to: ['a@x'], subject: 's' },
    });
    expect(a).toBe(b);
  });

  it('changes when the payload changes', () => {
    const a = fingerprintIdempotency({ ...base, payload: { body: 'b1' } });
    const b = fingerprintIdempotency({ ...base, payload: { body: 'b2' } });
    expect(a).not.toBe(b);
  });

  it('changes when an attachment hash changes (and is stable for the same hash)', () => {
    const att = (sha256: string) => ({
      filename: 'inv.pdf',
      contentType: 'application/pdf',
      sha256,
    });
    const a1 = fingerprintIdempotency({
      ...base,
      payload: { body: 'b' },
      attachments: [att('h1')],
    });
    const a2 = fingerprintIdempotency({
      ...base,
      payload: { body: 'b' },
      attachments: [att('h1')],
    });
    const b = fingerprintIdempotency({ ...base, payload: { body: 'b' }, attachments: [att('h2')] });
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
  });

  it('ignores method case and path differences matter', () => {
    const a = fingerprintIdempotency({ method: 'post', path: '/x', payload: {} });
    const b = fingerprintIdempotency({ method: 'POST', path: '/x', payload: {} });
    const c = fingerprintIdempotency({ method: 'POST', path: '/y', payload: {} });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});

describe('canonicalJson', () => {
  it('sorts object keys', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
    expect(canonicalJson({ a: 2, b: 1 })).toBe('{"a":2,"b":1}');
  });
  it('handles nested objects and arrays', () => {
    expect(canonicalJson({ z: [3, 2, 1], a: { y: 1, x: 2 } })).toBe(
      '{"a":{"x":2,"y":1},"z":[3,2,1]}',
    );
  });
});
