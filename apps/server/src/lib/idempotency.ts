// Request-level idempotency for write verbs (C1 / KEH-116).
//
// Pure logic + types. NO `db` import - the Drizzle adapter lives in
// `src/lib/idempotency-store.ts` and is only pulled in by routes. This file
// must stay importable without DATABASE_URL so `bun test` can exercise the
// reserve/replay/conflict/in_progress branches against a fake store.
//
// Model (Stripe-style, precedent: stripe_webhook_events):
//   1. reserve: INSERT (in_progress) ON CONFLICT (site_id, key) DO NOTHING.
//      - inserted  => this request owns the key; run the side effect, then commit.
//      - conflict  => a row for (site_id, key) exists; read it:
//          fingerprint mismatch            -> 409 idempotency_conflict
//          status 'done'                   -> replay the stored first result
//          status 'in_progress', fresh     -> 409 idempotency_in_progress (Retry-After)
//          status 'in_progress', stale     -> re-own (previous run crashed) and re-run
//
// Commit policy (design §7): commit ONLY on handler success. On a throw we do
// NOT commit - the side effect (a Cloudflare email send) may or may not have
// happened, so we cannot safely replay the error nor safely re-run immediately.
// The record stays 'in_progress': a fast retry gets 409 in_progress (back off),
// and after IN_PROGRESS_TTL_SEC a retry re-owns and re-runs. Route-level
// validation (no_recipients / body_required / size caps) runs BEFORE reserve,
// so those 4xx never touch this table. The residual double-send window is
// "server crashes after CF accepted the send but before commit" - rare, and a
// strict improvement over the status quo (any retry double-sends today).
import crypto from 'crypto';
import { ApiError } from '@/lib/api-error';

// How long an in_progress record blocks a retry before that retry may re-own
// it (i.e. how long we presume a crashed predecessor dead). Must exceed the
// real handler runtime (CF send + R2 upload + DB insert; <30s even for large
// attachments) - 5 min is ~10x headroom.
export const IN_PROGRESS_TTL_SEC = 5 * 60;

// How long a committed (done) result is replayed before the row expires and is
// reaped by the nightly cleanup. Matches Stripe's idempotency window.
export const RETENTION_SEC = 24 * 60 * 60;

export type IdempotencyRecord = {
  id: number;
  siteId: number;
  key: string;
  fingerprint: string;
  status: 'in_progress' | 'done';
  responseStatus: number | null;
  responseBody: unknown;
  createdAt: Date;
  expiresAt: Date;
};

// Narrow storage interface so the reserve/replay state machine is testable
// against an in-memory fake (see idempotency.test.ts) without a database. The
// Drizzle implementation is in src/lib/idempotency-store.ts.
export interface IdempotencyStore {
  // Insert a new in_progress row. Returns the row if THIS caller created it
  // (no prior row for (siteId, key) existed), else null (conflict).
  tryInsert(args: {
    siteId: number;
    key: string;
    fingerprint: string;
    expiresAt: Date;
    createdByEmail?: string;
  }): Promise<IdempotencyRecord | null>;
  // Read the existing row for (siteId, key), if any.
  find(siteId: number, key: string): Promise<IdempotencyRecord | null>;
  // Atomically re-own a stale in_progress row for re-run. Returns the row if
  // THIS caller won the exclusive re-own (the row was still in_progress AND its
  // createdAt was past the TTL), else null. The conditional is the sole arbiter
  // - two concurrent stale callers serialize on the row and only one wins, so
  // the loser never runs (no concurrent double-run). `now` is the injected
  // clock (the Drizzle store re-checks staleness against DB now() in the WHERE
  // clause; the fake store uses `now` directly).
  reclaim(
    id: number,
    args: {
      fingerprint: string;
      expiresAt: Date;
      createdByEmail?: string;
      now: Date;
    },
  ): Promise<IdempotencyRecord | null>;
  // Commit the first result so a duplicate key replays it. Conditional on the
  // row still being in_progress: a commit on an already-done row (or any
  // non-in_progress row) is a NO-OP, never an overwrite. This is required
  // because a slow owner can be re-owned in place (see `reclaim`), leaving two
  // owners holding the same recordId - an unconditional commit would let the
  // late commit clobber the committed done result (replay nondeterminism: two
  // retries of the same key replaying different responses). Mirrors the
  // exclusivity discipline of `reclaim`'s guarded UPDATE. First commit wins,
  // then stable; the choice of winner is NOT made deterministic by this guard.
  commit(id: number, result: { status: number; body: unknown }): Promise<void>;
}

export type IdempotencyReserveOutcome =
  | { kind: 'run'; recordId: number }
  | { kind: 'replay'; responseStatus: number; responseBody: unknown }
  | { kind: 'conflict' }
  | { kind: 'in_progress'; retryAfterSec: number };

// Reserve an idempotency slot for (siteId, key). See file-head for the state
// machine. `now` is injected so tests can fast-forward without touching the
// clock; production passes `new Date()`.
export async function reserveIdempotency(
  store: IdempotencyStore,
  args: { siteId: number; key: string; fingerprint: string; createdByEmail?: string; now?: Date },
): Promise<IdempotencyReserveOutcome> {
  const { siteId, key, fingerprint, createdByEmail } = args;
  const now = args.now ?? new Date();
  const expiresAt = new Date(now.getTime() + RETENTION_SEC * 1000);

  const inserted = await store.tryInsert({ siteId, key, fingerprint, expiresAt, createdByEmail });
  if (inserted) {
    return { kind: 'run', recordId: inserted.id };
  }

  // Conflict: a row for (site_id, key) exists. Read it to decide.
  const existing = await store.find(siteId, key);

  // Vanishingly unlikely: the row disappeared between conflict and read (the
  // nightly cleanup reaped an expired row in the race window). Re-attempt the
  // insert once; if still conflicting, tell the client to retry.
  if (!existing) {
    const retry = await store.tryInsert({ siteId, key, fingerprint, expiresAt, createdByEmail });
    if (retry) return { kind: 'run', recordId: retry.id };
    return { kind: 'in_progress', retryAfterSec: IN_PROGRESS_TTL_SEC };
  }

  if (existing.fingerprint !== fingerprint) {
    return { kind: 'conflict' };
  }

  if (existing.status === 'done') {
    return {
      kind: 'replay',
      responseStatus: existing.responseStatus ?? 200,
      responseBody: existing.responseBody,
    };
  }

  // status === 'in_progress'
  const ageSec = (now.getTime() - existing.createdAt.getTime()) / 1000;
  if (ageSec < IN_PROGRESS_TTL_SEC) {
    const retryAfterSec = Math.max(1, Math.ceil(IN_PROGRESS_TTL_SEC - ageSec));
    return { kind: 'in_progress', retryAfterSec };
  }

  // Stale: the predecessor is presumed dead. Atomically AND exclusively re-own
  // - the store's reclaim wins ONLY if the row is still in_progress AND its
  // createdAt is past the TTL (re-checked in the SQL WHERE for the Drizzle
  // store, so two concurrent stale callers serialize on the row lock and only
  // one wins). This closes the read-then-write race a non-conditional UPDATE
  // would leave open (both callers re-owning -> both running -> double-send).
  const won = await store.reclaim(existing.id, { fingerprint, expiresAt, createdByEmail, now });
  if (won) {
    return { kind: 'run', recordId: existing.id };
  }

  // Lost the reclaim: another stale caller re-owned the row, OR the original
  // completed, between our read and the conditional UPDATE. Re-read to return
  // replay (if it completed) vs 409 (if still in flight) - otherwise a row that
  // completed mid-reclaim would spuriously 409 instead of replaying.
  const current = await store.find(siteId, key);
  if (!current) {
    return { kind: 'in_progress', retryAfterSec: IN_PROGRESS_TTL_SEC };
  }
  if (current.fingerprint !== fingerprint) {
    return { kind: 'conflict' };
  }
  if (current.status === 'done') {
    return {
      kind: 'replay',
      responseStatus: current.responseStatus ?? 200,
      responseBody: current.responseBody,
    };
  }
  // Still in_progress (re-owned by another caller). Back off; the re-owner will
  // complete or crash, and the next retry re-evaluates from a fresh read.
  const curAgeSec = (now.getTime() - current.createdAt.getTime()) / 1000;
  const retryAfterSec =
    curAgeSec < IN_PROGRESS_TTL_SEC
      ? Math.max(1, Math.ceil(IN_PROGRESS_TTL_SEC - curAgeSec))
      : IN_PROGRESS_TTL_SEC;
  return { kind: 'in_progress', retryAfterSec };
}

export async function commitIdempotency(
  store: IdempotencyStore,
  recordId: number,
  result: { status: number; body: unknown },
): Promise<void> {
  await store.commit(recordId, result);
}

// Read the Idempotency-Key header off a Next-style headers bag (values may be
// string | string[] | undefined per the S4 shim's HeadersBag). Returns
// undefined when absent => runIdempotent treats that as pass-through.
export function readIdempotencyKey(headers: Record<string, unknown>): string | undefined {
  const v = headers['idempotency-key'];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

// High-level helper used by routes. `key === undefined` => no Idempotency-Key
// header => backward-compatible pass-through (old CLI / browser UI). `run` is
// the side-effecting handler (sendNewMessage / sendReply); it returns the
// success response that gets both returned to the client AND stored for
// replay. Throws ApiError (idempotency_conflict / idempotency_in_progress) for
// the 409 branches; re-throws anything `run` throws (without committing).
export async function runIdempotent(
  store: IdempotencyStore,
  args: {
    siteId: number;
    key: string | undefined;
    fingerprint: string;
    createdByEmail?: string;
    // Injected clock so tests can pin time (the in_progress branch compares
    // createdAt to now). Production leaves this unset -> real new Date().
    now?: Date;
    run: (context: { recordId?: number }) => Promise<{ status: number; body: unknown }>;
  },
): Promise<{ status: number; body: unknown }> {
  const { siteId, key, fingerprint, run, createdByEmail, now } = args;

  // No key => pass-through (backward compatible with old clients).
  if (!key) return run({});

  const outcome = await reserveIdempotency(store, {
    siteId,
    key,
    fingerprint,
    createdByEmail,
    now,
  });

  if (outcome.kind === 'replay') {
    return { status: outcome.responseStatus, body: outcome.responseBody };
  }
  if (outcome.kind === 'conflict') {
    throw new ApiError({
      code: 'idempotency_conflict',
      httpStatus: 409,
      message: 'Idempotency-Key was reused with a different request body.',
      detail: { key },
    });
  }
  if (outcome.kind === 'in_progress') {
    throw new ApiError({
      code: 'idempotency_in_progress',
      httpStatus: 409,
      message: 'A request with this Idempotency-Key is still in flight.',
      detail: { key, retry_after_sec: outcome.retryAfterSec },
      headers: { 'Retry-After': String(outcome.retryAfterSec) },
    });
  }

  // outcome.kind === 'run'
  try {
    const result = await run({ recordId: outcome.recordId });
    await commitIdempotency(store, outcome.recordId, result);
    return result;
  } catch (err) {
    // Do NOT commit: the side effect may have partially happened. Leave the
    // record in_progress so a fast retry backs off (409) and a post-TTL retry
    // re-owns. See file-head commit policy.
    throw err;
  }
}

// Stable canonicalization: JSON with sorted object keys, so two payloads that
// differ only in key order hash identically. Used by fingerprintIdempotency.
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
}

// Fingerprint of a parsed logical payload. Computed from the PARSED payload,
// NOT the raw request body: a multipart body's boundary is randomized by
// fetch per request, so raw-body hashing would drift across retries of the
// same logical send and misfire the conflict branch. The route already parses
// multipart/JSON into a normalized shape, so this stays stable.
//
// `attachments` carry a precomputed sha256 of their content (the route reads
// the bytes anyway); only the hash crosses into the fingerprint, not the
// bytes themselves.
export function fingerprintIdempotency(parts: {
  method: string;
  path: string;
  payload: unknown;
  attachments?: Array<{ filename: string; contentType: string; sha256: string }>;
}): string {
  const sha = crypto.createHash('sha256');
  sha.update(parts.method.toUpperCase());
  sha.update('\n');
  sha.update(parts.path);
  sha.update('\n');
  sha.update(canonicalJson(parts.payload));
  if (parts.attachments && parts.attachments.length > 0) {
    sha.update('\n');
    for (const a of parts.attachments) {
      sha.update(a.sha256);
      sha.update(':');
      sha.update(a.filename);
      sha.update(':');
      sha.update(a.contentType);
      sha.update('\n');
    }
  }
  return sha.digest('hex');
}
