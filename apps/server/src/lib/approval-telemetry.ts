// Approval telemetry (autonomy step 1, decision:
// docs/context/arcops/2026-09-05-autonomy-retiering-decision.md).
//
// Writers record one 'presented' row when an approval surface becomes
// actionable and one 'decided' row when the human acts, inside the SAME
// transaction as the business write so telemetry can never claim a decision
// that did not happen. `computeApprovalMetrics` derives latency, abandonment
// and edit rate at read time; there is no derived state to drift.

import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';

import { approvalEvents } from '@/db/schema';

export type ApprovalSurface =
  | 'calendar_item'
  | 'work_execution'
  | 'work_decision'
  | 'publish_preview';
export type ApprovalDecision = 'approved' | 'rejected' | 'edited_approved';

// V1 §3/§6: rejecting a Work in review requires one of these reasons; the
// rejection rate split by reason is a delivery-quality metric. Optional free
// text rides in the decision metadata as `note`.
export type WorkRejectReason = 'direction' | 'quality' | 'timing' | 'other';
export const WORK_REJECT_REASONS: readonly WorkRejectReason[] = [
  'direction',
  'quality',
  'timing',
  'other',
];

type ApprovalEventTx = {
  insert: (table: typeof approvalEvents) => {
    values: (values: {
      eventUid: string;
      orgId: string;
      siteId: number;
      surface: ApprovalSurface;
      subjectUid: string;
      phase: 'presented' | 'decided';
      decision?: ApprovalDecision | null;
      actor: string;
      metadataJson?: Record<string, unknown>;
      createdAt: Date;
    }) => Promise<unknown>;
  };
};

export function newApprovalEventUid(): string {
  return `ape_${randomBytes(16).toString('hex')}`;
}

export async function recordApprovalPresented(
  tx: ApprovalEventTx,
  input: {
    orgId: string;
    siteId: number;
    surface: ApprovalSurface;
    subjectUid: string;
    actor: string;
    metadata?: Record<string, unknown>;
    now: Date;
  },
): Promise<void> {
  await tx.insert(approvalEvents).values({
    eventUid: newApprovalEventUid(),
    orgId: input.orgId,
    siteId: input.siteId,
    surface: input.surface,
    subjectUid: input.subjectUid,
    phase: 'presented',
    decision: null,
    actor: input.actor,
    metadataJson: input.metadata,
    createdAt: input.now,
  });
}

export async function recordApprovalDecision(
  tx: ApprovalEventTx,
  input: {
    orgId: string;
    siteId: number;
    surface: ApprovalSurface;
    subjectUid: string;
    decision: ApprovalDecision;
    actor: string;
    metadata?: Record<string, unknown>;
    now: Date;
  },
): Promise<void> {
  await tx.insert(approvalEvents).values({
    eventUid: newApprovalEventUid(),
    orgId: input.orgId,
    siteId: input.siteId,
    surface: input.surface,
    subjectUid: input.subjectUid,
    phase: 'decided',
    decision: input.decision,
    actor: input.actor,
    metadataJson: input.metadata,
    createdAt: input.now,
  });
}

export type ApprovalSurfaceMetrics = {
  surface: ApprovalSurface;
  presented: number;
  decided: number;
  approved: number;
  rejected: number;
  editedApproved: number;
  // Share of decided subjects whose decision was an edit-free approval — the
  // base rate the unlock rule ("N consecutive no-edit approvals") multiplies.
  noEditApprovalRate: number | null;
  medianLatencySeconds: number | null;
  p90LatencySeconds: number | null;
  // Presented longer ago than the abandon window with no decision yet.
  abandoned: number;
};

type MetricsDb = {
  exec: <T = any>(query: ReturnType<typeof sql>) => Promise<T[]>;
};

export async function computeApprovalMetrics(
  db: MetricsDb,
  input: { orgId: string; siteId: number; abandonAfterDays?: number },
): Promise<ApprovalSurfaceMetrics[]> {
  const abandonAfterDays = input.abandonAfterDays ?? 7;
  const rows = await db.exec<Record<string, unknown>>(sql`
    WITH subjects AS (
      SELECT surface, subject_uid,
             min(created_at) FILTER (WHERE phase = 'presented') AS presented_at,
             min(created_at) FILTER (WHERE phase = 'decided') AS decided_at,
             (array_agg(decision ORDER BY created_at)
               FILTER (WHERE phase = 'decided'))[1] AS first_decision
      FROM approval_events
      WHERE org_id = ${input.orgId} AND site_id = ${input.siteId}
      GROUP BY surface, subject_uid
    )
    SELECT surface,
           count(*) FILTER (WHERE presented_at IS NOT NULL)::int AS presented,
           count(*) FILTER (WHERE decided_at IS NOT NULL)::int AS decided,
           count(*) FILTER (WHERE first_decision = 'approved')::int AS approved,
           count(*) FILTER (WHERE first_decision = 'rejected')::int AS rejected,
           count(*) FILTER (WHERE first_decision = 'edited_approved')::int AS edited_approved,
           percentile_cont(0.5) WITHIN GROUP (
             ORDER BY extract(epoch FROM decided_at - presented_at)
           ) FILTER (WHERE decided_at IS NOT NULL AND presented_at IS NOT NULL)
             AS median_latency_seconds,
           percentile_cont(0.9) WITHIN GROUP (
             ORDER BY extract(epoch FROM decided_at - presented_at)
           ) FILTER (WHERE decided_at IS NOT NULL AND presented_at IS NOT NULL)
             AS p90_latency_seconds,
           count(*) FILTER (
             WHERE decided_at IS NULL
               AND presented_at < now() - make_interval(days => ${abandonAfterDays})
           )::int AS abandoned
    FROM subjects
    GROUP BY surface
    ORDER BY surface
  `);
  return rows.map((row) => {
    const decided = Number(row.decided ?? 0);
    const approved = Number(row.approved ?? 0);
    return {
      surface: row.surface as ApprovalSurface,
      presented: Number(row.presented ?? 0),
      decided,
      approved,
      rejected: Number(row.rejected ?? 0),
      editedApproved: Number(row.edited_approved ?? 0),
      noEditApprovalRate: decided > 0 ? approved / decided : null,
      medianLatencySeconds:
        row.median_latency_seconds == null ? null : Number(row.median_latency_seconds),
      p90LatencySeconds: row.p90_latency_seconds == null ? null : Number(row.p90_latency_seconds),
      abandoned: Number(row.abandoned ?? 0),
    };
  });
}
