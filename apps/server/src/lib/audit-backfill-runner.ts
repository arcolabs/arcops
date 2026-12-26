// Phase 3 of the audit unification: copy the legacy `audit_logs` rows that have
// an org into the append-only ledger (`docs/design/audit-ledger-consolidation.md`).
//
// This is the program's only one-way door: `audit_events` is append-only, so a
// committed mistake cannot be deleted through any product path. Three properties
// are therefore built in rather than remembered:
//
//   1. A dry run (`apply: false`) computes and prints exactly what the apply
//      would insert, without writing anything. The rows are the real ones and
//      the mapping is the same function the live adapter uses, so the plan and
//      the port cannot disagree.
//   2. The apply writes inside ONE transaction, behind an advisory lock, with a
//      readback, and commits only if the readback matches. A mismatch throws,
//      which rolls everything back before it is visible.
//   3. Every row's idempotency key is derived from the legacy row id, so the
//      unique `(org_id, idempotency_key)` index makes a re-run a no-op by
//      construction. Running it twice cannot duplicate the archive.
//
// The fingerprint check lives here rather than in the script so the same rule
// applies wherever it is invoked: a `DATABASE_URL` pointing at another database
// is refused instead of silently backfilling the wrong one (the 2026-07-30 and
// 2026-08-16 incidents both came from exactly that).
import { sql } from 'drizzle-orm';

import type { DB } from '@/db/types';
import { auditEvents, auditLogs, organization } from '@/db/schema';
import { writeAuditEvent } from '@/lib/db/audit-events';
import {
  backfillIdempotencyKey,
  backfilledPayload,
  mapLegacyRow,
  summarizeBackfill,
  type BackfillSummary,
} from '@/lib/audit-backfill';

// Any constant works; what matters is that two concurrent runs cannot interleave.
const BACKFILL_LOCK_KEY = 8_230_911;

export type BackfillReport = {
  fingerprint: string;
  summary: BackfillSummary;
  created: number;
  alreadyPresent: number;
  taggedRows: number;
};

export function liveFingerprint(): string {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error('DATABASE_URL is not set');
  const url = new URL(raw);
  return `${url.hostname}/${url.pathname.replace(/^\//, '')}`;
}

// The handle arrives as a parameter because `src/**` may not import the raw
// client (the tenant-guard ratchet): the script in `scripts/**` imports it and
// passes it in, and so does the pg suite.
export type BackfillDb = Pick<DB, 'select' | 'transaction'>;

// Everything the run needs to decide what it would do, expressed against a
// handle that may be read-write or read-only: the caller decides which.
async function readArchive(handle: Pick<DB, 'select'>) {
  const rows = await handle.select().from(auditLogs).orderBy(auditLogs.id);
  const orgs = await handle.select({ id: organization.id }).from(organization);
  return { rows, summary: summarizeBackfill(rows, new Set(orgs.map((row) => row.id))) };
}

export async function runAuditBackfill(
  db: BackfillDb,
  options: {
    apply: boolean;
    /** Must equal the live fingerprint when given. Required by the script. */
    expectedTarget?: string;
    log?: (line: string) => void;
  },
): Promise<BackfillReport> {
  const log = options.log ?? ((line: string) => console.log(line));
  const fingerprint = liveFingerprint();
  if (options.expectedTarget !== undefined && options.expectedTarget !== fingerprint) {
    throw new Error(
      `Refusing to run: expected target ${options.expectedTarget} != live ${fingerprint}.`,
    );
  }

  // The dry run is the pass an operator runs first, and it is the pass that can
  // safely be run against the live database (it ran against production's real
  // archive on 2026-09-15). Read-only is a property of the database, not of this
  // code: a future edit that reached for a write in the dry path would be
  // refused with SQLSTATE 25006 instead of touching the archive. The apply keeps
  // its own single read-write transaction below.
  const { rows, summary } = options.apply
    ? await readArchive(db)
    : await db.transaction((tx) => readArchive(tx), { accessMode: 'read only' });

  log(`target ${fingerprint}`);
  log(JSON.stringify(summary, null, 2));

  if (summary.unresolvableOrgs.length > 0) {
    throw new Error(
      `Refusing to run: ${summary.unresolvableOrgs.length} org(s) in the archive have no organization row, so the ledger's FK would refuse their rows: ${summary.unresolvableOrgs.join(', ')}. Decide what those rows become first.`,
    );
  }
  if (summary.degradedActions.length > 0) {
    // Not fatal: the mapping degrades an off-shape action and reports it, and a
    // degraded action in historical data is a fact worth reading before writing.
    log(`degraded actions (written as legacy.<name>): ${summary.degradedActions.join(', ')}`);
  }
  if (!options.apply) {
    log(`dry run: nothing written. ${summary.mapped} row(s) would move to the ledger.`);
    return { fingerprint, summary, created: 0, alreadyPresent: 0, taggedRows: 0 };
  }

  let created = 0;
  let alreadyPresent = 0;
  let taggedRows = 0;
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${BACKFILL_LOCK_KEY})`);
    for (const row of rows) {
      const mapped = mapLegacyRow(row);
      if (!mapped.ledger) continue;
      const result = await writeAuditEvent(tx, {
        ...mapped.ledger,
        payloadJson: backfilledPayload(mapped.ledger, row.id),
        idempotencyKey: backfillIdempotencyKey(row.id),
      });
      if (result.created) created += 1;
      else alreadyPresent += 1;
    }

    // Readback inside the transaction, before committing: the number of tagged
    // rows must equal the number of rows this run is supposed to have ported
    // (a re-run finds them all already present, which is the same number).
    const [readback] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(auditEvents)
      .where(sql`${auditEvents.payloadJson} ? 'legacyAuditLogId'`);
    taggedRows = readback?.n ?? 0;
    log(`readback: ${taggedRows} tagged row(s), ${summary.mapped} legacy row(s) with an org`);
    if (taggedRows !== summary.mapped) {
      throw new Error(
        `Readback mismatch: ${taggedRows} tagged row(s) != ${summary.mapped} mappable legacy row(s). Rolling back.`,
      );
    }
  });

  log(`applied: ${created} created, ${alreadyPresent} already present (idempotent re-run)`);
  return { fingerprint, summary, created, alreadyPresent, taggedRows };
}
