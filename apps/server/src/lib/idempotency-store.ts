// Drizzle implementation of IdempotencyStore. Kept separate from the pure
// `idempotency.ts` so the latter (and its tests) never import `db` - which
// throws at module load when DATABASE_URL is unset (src/db/client.ts).
import { and, eq, sql } from 'drizzle-orm';
import { db } from '@/lib/db';
import { idempotencyRecords } from '@/db/schema';
import {
  type IdempotencyStore,
  type IdempotencyRecord,
  RETENTION_SEC,
  IN_PROGRESS_TTL_SEC,
} from '@/lib/idempotency';

type DrizzleRow = typeof idempotencyRecords.$inferSelect;

function toRecord(row: DrizzleRow): IdempotencyRecord {
  return {
    id: row.id,
    siteId: row.siteId,
    key: row.key,
    fingerprint: row.fingerprint,
    status: row.status as 'in_progress' | 'done',
    responseStatus: row.responseStatus,
    responseBody: row.responseBody,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
}

export const drizzleIdempotencyStore: IdempotencyStore = {
  async tryInsert(args) {
    const now = new Date();
    const [row] = await db
      .insert(idempotencyRecords)
      .values({
        siteId: args.siteId,
        key: args.key,
        fingerprint: args.fingerprint,
        status: 'in_progress',
        createdByEmail: args.createdByEmail ?? null,
        // createdAt defaults to now() in DB; set expiresAt explicitly.
        expiresAt: args.expiresAt,
      })
      .onConflictDoNothing({ target: [idempotencyRecords.siteId, idempotencyRecords.key] })
      .returning();
    return row ? toRecord(row) : null;
  },

  async find(siteId, key) {
    const [row] = await db
      .select()
      .from(idempotencyRecords)
      .where(and(eq(idempotencyRecords.siteId, siteId), eq(idempotencyRecords.key, key)))
      .limit(1);
    return row ? toRecord(row) : null;
  },

  async reclaim(id, args) {
    // Atomic EXCLUSIVE re-own. The WHERE clause is the sole arbiter: the row
    // is re-owned ONLY if it is still in_progress AND its created_at is past
    // the TTL (predecessor presumed dead). Two concurrent stale callers
    // serialize on the Postgres row lock - the first UPDATE commits and makes
    // created_at fresh, so the second's WHERE fails and it returns no row
    // (caller falls through to 409 in_progress). No read-then-write race, no
    // concurrent double-run. created_at is reset to DB now() so the re-owned
    // row gets a fresh TTL window before another retry may reclaim it.
    const [row] = await db
      .update(idempotencyRecords)
      .set({
        fingerprint: args.fingerprint,
        status: 'in_progress',
        responseStatus: null,
        responseBody: null,
        createdByEmail: args.createdByEmail ?? null,
        createdAt: sql`now()`,
        expiresAt: args.expiresAt,
      })
      .where(
        and(
          eq(idempotencyRecords.id, id),
          eq(idempotencyRecords.status, 'in_progress'),
          sql`${idempotencyRecords.createdAt} < now() - interval '${sql.raw(String(IN_PROGRESS_TTL_SEC))} seconds'`,
        ),
      )
      .returning();
    return row ? toRecord(row) : null;
  },

  async commit(id, result) {
    // Conditional commit, mirroring `reclaim`'s guarded UPDATE: the row is
    // flipped to done ONLY if it is still in_progress. A stale owner whose
    // handler outlived IN_PROGRESS_TTL_SEC can be re-owned in place (see
    // reserveIdempotency's stale-reclaim branch), leaving two owners holding
    // the same recordId. With an unconditional UPDATE the late commit would
    // clobber the already-committed done result (or the re-owner's in-flight
    // row), so two retries of the same key could replay DIFFERENT responses
    // - violating the replay-stability contract. The status guard makes that
    // late commit a no-op: first commit wins, and the row is then stable. It
    // does NOT make the choice of winner deterministic (that would require an
    // ownership/epoch fence set at reclaim time); only one commit can match
    // the in_progress predicate, after which the row is immutable.
    await db
      .update(idempotencyRecords)
      .set({
        status: 'done',
        responseStatus: result.status,
        responseBody: result.body,
      })
      .where(and(eq(idempotencyRecords.id, id), eq(idempotencyRecords.status, 'in_progress')));
  },
};

// Re-exported so routes import the store + the high-level helper from one place.
export { RETENTION_SEC };
