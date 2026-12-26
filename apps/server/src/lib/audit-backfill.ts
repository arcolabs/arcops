// Pure helpers for the audit backfill (phase 3 of
// `docs/design/audit-ledger-consolidation.md`). Nothing here touches a
// database: the runner in `scripts/backfill-audit-ledger.ts` owns the
// transaction, and this module owns the decisions that must be reviewable
// without one.
//
// The mapping itself is NOT re-implemented here. `mapLegacyAuditInput` is the
// same function the live adapter uses, which is the whole point: the backfill
// cannot disagree with the port about what a legacy row becomes.
import {
  mapLegacyAuditInput,
  type MappedAuditEvent,
  type MappedLegacyAudit,
} from './audit-mapping';
import type { auditLogs } from '@/db/schema';

export type LegacyAuditRow = typeof auditLogs.$inferSelect;

// The ledger's idempotency key for a ported row, derived from the legacy row id.
// `writeAuditEvent` hashes it and enforces uniqueness per org, so re-running the
// backfill is a no-op by construction. A random key (what a live write uses)
// would duplicate the whole archive on every re-run, which is the one failure a
// one-way-door operation must not have.
export function backfillIdempotencyKey(legacyId: number): string {
  return `legacy-audit-log:${legacyId}`;
}

// A legacy row expressed as the mapping's input. `req` carries the attribution
// columns the legacy table stamped on write (org, api key, scope), so the port
// loses nothing that the old row recorded.
export function toMappingInput(row: LegacyAuditRow) {
  return {
    user: { userId: row.userId, email: row.userEmail },
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
    metadata: row.metadata,
    req: {
      org: { orgId: row.orgId },
      apiKey: { id: row.apiKeyId, scope: row.scope },
    },
    siteId: row.siteId,
  };
}

// `occurredAt` is the legacy row's own timestamp, never "now": a backfilled row
// must sort where it happened.
export function mapLegacyRow(row: LegacyAuditRow): MappedLegacyAudit {
  return mapLegacyAuditInput(toMappingInput(row), row.createdAt);
}

// Every ported row is tagged, so the run can be identified and, if it ever has
// to be undone, exactly the rows it wrote can be found. This is the tag the
// documented break-glass procedure keys on.
export function backfilledPayload(
  mapped: MappedAuditEvent,
  legacyId: number,
): Record<string, unknown> {
  return { ...(mapped.payloadJson ?? {}), legacyAuditLogId: legacyId };
}

export type BackfillSummary = {
  /** Every legacy row considered. */
  scanned: number;
  /** Rows the ledger can hold: the ones with an org. */
  mapped: number;
  /** Rows with no org (platform-level). They stay in the archive by design. */
  platformOnly: number;
  /** Rows whose org has no `organization` row, so the ledger's FK would refuse them. */
  unresolvableOrgs: string[];
  /** Actions the shape check refused and the mapping degraded. Expected: none. */
  degradedActions: string[];
  actorNamespaces: Record<string, number>;
  subjectTypes: Record<string, number>;
  perOrg: Record<string, number>;
};

function tally(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

// What the apply would do, computed from the rows alone (plus the set of orgs the
// database actually has), so it can run before anything is written. A dry run
// that needs no transaction is the cheapest possible guard on a one-way door.
export function summarizeBackfill(
  rows: readonly LegacyAuditRow[],
  knownOrgIds: ReadonlySet<string>,
): BackfillSummary {
  const summary: BackfillSummary = {
    scanned: rows.length,
    mapped: 0,
    platformOnly: 0,
    unresolvableOrgs: [],
    degradedActions: [],
    actorNamespaces: {},
    subjectTypes: {},
    perOrg: {},
  };
  const unresolvable = new Set<string>();
  const degraded = new Set<string>();

  for (const row of rows) {
    const mapped = mapLegacyRow(row);
    if (!mapped.ledger) {
      summary.platformOnly += 1;
      continue;
    }
    summary.mapped += 1;
    tally(summary.actorNamespaces, mapped.ledger.actor.split(':')[0]);
    tally(summary.subjectTypes, mapped.ledger.subjectType);
    tally(summary.perOrg, mapped.ledger.orgId);
    if (!knownOrgIds.has(mapped.ledger.orgId)) unresolvable.add(mapped.ledger.orgId);
    if (mapped.ledger.actionDegraded) degraded.add(row.action);
  }

  summary.unresolvableOrgs = [...unresolvable].sort();
  summary.degradedActions = [...degraded].sort();
  return summary;
}
