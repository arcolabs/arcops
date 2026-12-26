// Regression test for the legacy synchronous draft-send one-shot claim
// (KEH-116 C1, second e2e + final-review TOCTOU). Durable async promotion is
// covered against real Postgres in inbox-delivery-runner.pg.test.ts, where
// sent_at, message, delivery, and thread projection commit in one transaction.
//
// Production e2e: a draft-send retry returned 404 instead of replaying (the
// route loaded the draft with `sentAt IS NULL` inside run). Final review then
// flagged the replacement `if (draft.sentAt)` check as a TOCTOU: two concurrent
// senders could both see sentAt=null and both sendReply. The fix is an ATOMIC
// claim: UPDATE inbox_drafts SET sent_at=now() WHERE id=$draftId AND
// sent_at IS NULL RETURNING id - only the winner sends; the loser 409s. On
// sendReply failure the claim is released (sent_at reset) so a CF failure
// doesn't permanently lock the draft.
//
// This test drives the route's run callback through the REAL runIdempotent
// engine + a FakeStore, with a fake atomic `claim` that models the SQL
// `WHERE sent_at IS NULL` (first caller wins). The real atomicity is the
// Postgres row lock in the UPDATE; this pins the orchestration around it.
import { describe, it, expect } from 'bun:test';
import {
  runIdempotent,
  fingerprintIdempotency,
  type IdempotencyStore,
  type IdempotencyRecord,
} from '@/lib/idempotency';
import { ApiError } from '@/lib/api-error';

class FakeStore implements IdempotencyStore {
  private rows = new Map<string, IdempotencyRecord>();
  private nextId = 1;
  private keyOf(siteId: number, key: string) {
    return `${siteId}:${key}`;
  }
  async tryInsert(a: {
    siteId: number;
    key: string;
    fingerprint: string;
    expiresAt: Date;
    createdByEmail?: string;
  }) {
    const k = this.keyOf(a.siteId, a.key);
    if (this.rows.has(k)) return null;
    const row: IdempotencyRecord = {
      id: this.nextId++,
      siteId: a.siteId,
      key: a.key,
      fingerprint: a.fingerprint,
      status: 'in_progress',
      responseStatus: null,
      responseBody: null,
      createdAt: new Date(),
      expiresAt: a.expiresAt,
    };
    this.rows.set(k, row);
    return row;
  }
  async find(siteId: number, key: string) {
    return this.rows.get(this.keyOf(siteId, key)) ?? null;
  }
  async reclaim() {
    return null;
  }
  async commit(id: number, result: { status: number; body: unknown }) {
    for (const r of this.rows.values())
      if (r.id === id) {
        r.status = 'done';
        r.responseStatus = result.status;
        r.responseBody = result.body;
      }
  }
}

const SITE = 8;
const DRAFT_ID = 45;
const PATH = `/api/sites/${SITE}/inbox/threads/479/drafts/${DRAFT_ID}/send`;
function fp(body: string) {
  return fingerprintIdempotency({
    method: 'POST',
    path: PATH,
    payload: { draftId: DRAFT_ID, bodyText: body },
  });
}

// Fake atomic claim: models `UPDATE ... SET sent_at=now() WHERE sent_at IS NULL
// RETURNING id`. First caller wins (sets sentAt); concurrent callers lose.
function makeClaim(draft: { sentAt: Date | null }) {
  return {
    tryClaim(): boolean {
      if (draft.sentAt) return false;
      draft.sentAt = new Date();
      return true;
    },
    release(): void {
      draft.sentAt = null;
    },
  };
}

// Mimics the synchronous route callback: atomic claim -> sendReply (release
// on throw) -> return. `sendReply` is async so concurrency tests can interleave
// at the await (exercising claim-during-send).
function makeRun(
  draft: { bodyText: string; sentAt: Date | null },
  sendReply: () => Promise<number>,
  claim: ReturnType<typeof makeClaim>,
) {
  return async () => {
    if (!claim.tryClaim()) {
      throw new ApiError({
        code: 'draft_already_sent',
        httpStatus: 409,
        message:
          'Draft was already sent. Retry with the same Idempotency-Key to retrieve the original result.',
      });
    }
    let messageId: number;
    try {
      messageId = await sendReply();
    } catch (err) {
      claim.release(); // rollback - don't permanently lock the draft
      throw err;
    }
    return { status: 200, body: { ok: true, messageId } };
  };
}

const sendOk =
  (counter: { n: number }, id = 676) =>
  async (): Promise<number> => {
    counter.n++;
    await Promise.resolve();
    return id;
  };

describe('draft-send atomic claim (KEH-116 C1 regression)', () => {
  it('same-key retry replays WITHOUT re-running (no double-send)', async () => {
    const store = new FakeStore();
    const draft = { bodyText: 'hello', sentAt: null };
    const claim = makeClaim(draft);
    const counter = { n: 0 };
    const now = new Date();
    const first = await runIdempotent(store, {
      siteId: SITE,
      key: 'k',
      fingerprint: fp(draft.bodyText),
      now,
      run: makeRun(draft, sendOk(counter), claim),
    });
    expect(first).toEqual({ status: 200, body: { ok: true, messageId: 676 } });
    expect(draft.sentAt).not.toBeNull();
    // Same key + body -> reserve replays -> run NOT executed.
    const second = await runIdempotent(store, {
      siteId: SITE,
      key: 'k',
      fingerprint: fp(draft.bodyText),
      now,
      run: makeRun(draft, sendOk(counter), claim),
    });
    expect(second).toEqual({ status: 200, body: { ok: true, messageId: 676 } });
    expect(counter.n).toBe(1);
  });

  it('keyless retry of an already-sent draft -> 409 draft_already_sent (not double-send)', async () => {
    const store = new FakeStore();
    const draft = { bodyText: 'hello', sentAt: null };
    const claim = makeClaim(draft);
    const counter = { n: 0 };
    const now = new Date();
    await runIdempotent(store, {
      siteId: SITE,
      key: 'k',
      fingerprint: fp(draft.bodyText),
      now,
      run: makeRun(draft, sendOk(counter), claim),
    });
    let caught: ApiError | undefined;
    try {
      await runIdempotent(store, {
        siteId: SITE,
        key: undefined,
        fingerprint: fp(draft.bodyText),
        now,
        run: makeRun(draft, sendOk(counter), claim),
      });
    } catch (e) {
      caught = e as ApiError;
    }
    expect(caught?.code).toBe('draft_already_sent');
    expect(caught?.httpStatus).toBe(409);
    expect(counter.n).toBe(1);
  });

  it('key-mismatched retry of an already-sent draft -> 409 (not double-send)', async () => {
    const store = new FakeStore();
    const draft = { bodyText: 'hello', sentAt: null };
    const claim = makeClaim(draft);
    const counter = { n: 0 };
    const now = new Date();
    await runIdempotent(store, {
      siteId: SITE,
      key: 'k1',
      fingerprint: fp(draft.bodyText),
      now,
      run: makeRun(draft, sendOk(counter), claim),
    });
    let caught: ApiError | undefined;
    try {
      await runIdempotent(store, {
        siteId: SITE,
        key: 'k2',
        fingerprint: fp(draft.bodyText),
        now,
        run: makeRun(draft, sendOk(counter), claim),
      });
    } catch (e) {
      caught = e as ApiError;
    }
    expect(caught?.code).toBe('draft_already_sent');
    expect(counter.n).toBe(1);
  });

  it('edited draft body + same key -> 409 idempotency_conflict (not a wrong replay)', async () => {
    const store = new FakeStore();
    const draft = { bodyText: 'hello', sentAt: null };
    const claim = makeClaim(draft);
    const counter = { n: 0 };
    const now = new Date();
    await runIdempotent(store, {
      siteId: SITE,
      key: 'k',
      fingerprint: fp(draft.bodyText),
      now,
      run: makeRun(draft, sendOk(counter), claim),
    });
    let caught: ApiError | undefined;
    try {
      await runIdempotent(store, {
        siteId: SITE,
        key: 'k',
        fingerprint: fp('edited body'),
        now,
        run: makeRun(draft, sendOk(counter), claim),
      });
    } catch (e) {
      caught = e as ApiError;
    }
    expect(caught?.code).toBe('idempotency_conflict');
    expect(counter.n).toBe(1);
  });

  it('concurrent: two paths racing for the same draft -> exactly ONE winner', async () => {
    // The TOCTOU regression: two concurrent senders must not both sendReply.
    // The atomic claim guarantees exactly one winner; the loser 409s.
    const store = new FakeStore();
    const draft = { bodyText: 'hello', sentAt: null };
    const claim = makeClaim(draft); // shared atomic claim
    const counter = { n: 0 };
    const now = new Date();
    // Two DIFFERENT keys -> both tryInsert succeed -> both run -> claim decides.
    const results = await Promise.allSettled([
      runIdempotent(store, {
        siteId: SITE,
        key: 'k1',
        fingerprint: fp(draft.bodyText),
        now,
        run: makeRun(draft, sendOk(counter), claim),
      }),
      runIdempotent(store, {
        siteId: SITE,
        key: 'k2',
        fingerprint: fp(draft.bodyText),
        now,
        run: makeRun(draft, sendOk(counter), claim),
      }),
    ]);
    const codes = results.map((r) =>
      r.status === 'fulfilled' ? 'ok' : (r.reason as ApiError).code,
    );
    expect(codes.filter((c) => c === 'ok').length).toBe(1); // exactly one winner
    expect(codes.filter((c) => c === 'draft_already_sent').length).toBe(1); // exactly one loser
    expect(counter.n).toBe(1); // exactly one sendReply
  });

  it('sendReply failure releases the claim (draft not permanently locked)', async () => {
    const store = new FakeStore();
    const draft = { bodyText: 'hello', sentAt: null };
    const claim = makeClaim(draft);
    const counter = { n: 0 };
    const sendFail = async (): Promise<number> => {
      counter.n++;
      await Promise.resolve();
      throw new Error('cf_send_failed: boom');
    };
    const now = new Date();
    let threw = false;
    try {
      await runIdempotent(store, {
        siteId: SITE,
        key: 'k',
        fingerprint: fp(draft.bodyText),
        now,
        run: makeRun(draft, sendFail, claim),
      });
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(counter.n).toBe(1);
    // Claim released -> draft is retryable (not permanently locked by the CF failure).
    expect(draft.sentAt).toBeNull();
  });
});
