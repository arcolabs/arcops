import { and, asc, eq, inArray, isNotNull, sql } from 'drizzle-orm';

import { db } from '@/lib/db';
import { issueActions } from '@/db/schema';
import { hashPayload } from './idempotency';
import type { Actor, ApprovalState, RiskLevel } from './types';

export type IssueActionRow = typeof issueActions.$inferSelect;

export type CreateIssueActionInput = {
  orgId: string;
  // Natural parents (decoupled from the now-removed issues table). At least one
  // of these should be set so the action is attributable.
  siteId?: number | null;
  inboxThreadId?: number | null;
  contextNodeId?: number | null;
  createdByRunId?: number | null;
  actionType: string;
  payloadJson: unknown;
  payloadPreview?: string | null;
  riskLevel?: RiskLevel;
  approvalState?: ApprovalState;
  policyDecisionJson?: unknown;
};

export async function createIssueAction(input: CreateIssueActionInput): Promise<IssueActionRow> {
  return db.transaction(async (tx) => {
    // Serialize action creation with a concurrent site move. Every site that
    // can be reached through a natural parent is share-locked before the
    // parent/org check; moveSiteToOrg takes the conflicting update lock first.
    await tx.execute(sql`
      SELECT s.id
      FROM sites s
      WHERE s.org_id = ${input.orgId}
        AND (
          s.id = ${input.siteId ?? null}
          OR s.id = (SELECT site_id FROM inbox_threads WHERE id = ${input.inboxThreadId ?? null})
          OR s.id = (SELECT site_id FROM site_context_nodes WHERE id = ${input.contextNodeId ?? null})
          OR s.id = (
            SELECT COALESCE(run.site_id, event.site_id, source.site_id)
            FROM agent_runs run
            LEFT JOIN agent_events event ON event.id = run.event_id
            LEFT JOIN agent_sources source ON source.id = event.source_id
            WHERE run.id = ${input.createdByRunId ?? null}
          )
        )
      FOR SHARE OF s
    `);

    const [parents] = await tx.execute<{
      site_ok: boolean;
      thread_ok: boolean;
      context_ok: boolean;
      run_ok: boolean;
      site_scope_ok: boolean;
    }>(sql`
      SELECT
        ${input.siteId == null} OR EXISTS (
          SELECT 1 FROM sites WHERE id = ${input.siteId ?? null} AND org_id = ${input.orgId}
        ) AS site_ok,
        ${input.inboxThreadId == null} OR EXISTS (
          SELECT 1 FROM inbox_threads th
          JOIN sites s ON s.id = th.site_id
          WHERE th.id = ${input.inboxThreadId ?? null} AND s.org_id = ${input.orgId}
        ) AS thread_ok,
        ${input.contextNodeId == null} OR EXISTS (
          SELECT 1 FROM site_context_nodes node
          JOIN sites s ON s.id = node.site_id
          WHERE node.id = ${input.contextNodeId ?? null} AND s.org_id = ${input.orgId}
        ) AS context_ok,
        ${input.createdByRunId == null} OR EXISTS (
          SELECT 1 FROM agent_runs run
          WHERE run.id = ${input.createdByRunId ?? null} AND run.org_id = ${input.orgId}
        ) AS run_ok,
        (
          SELECT count(DISTINCT parent.site_id) <= 1
            AND (count(parent.site_id) = 0 OR count(parent.site_id) = count(*))
          FROM (VALUES
            (${input.siteId != null}, ${input.siteId ?? null}::integer),
            (
              ${input.inboxThreadId != null},
              (SELECT site_id FROM inbox_threads WHERE id = ${input.inboxThreadId ?? null})
            ),
            (
              ${input.contextNodeId != null},
              (SELECT site_id FROM site_context_nodes WHERE id = ${input.contextNodeId ?? null})
            ),
            (
              ${input.createdByRunId != null},
              (
                SELECT COALESCE(run.site_id, event.site_id, source.site_id)
                FROM agent_runs run
                LEFT JOIN agent_events event ON event.id = run.event_id
                LEFT JOIN agent_sources source ON source.id = event.source_id
                WHERE run.id = ${input.createdByRunId ?? null}
              )
            )
          ) AS parent(supplied, site_id)
          WHERE parent.supplied
        ) AS site_scope_ok
    `);
    if (!parents?.site_ok || !parents.thread_ok || !parents.context_ok || !parents.run_ok) {
      throw new Error('agent_action_parent_not_in_org');
    }
    if (!parents.site_scope_ok) throw new Error('agent_action_parent_site_mismatch');
    const [row] = await tx
      .insert(issueActions)
      .values({
        orgId: input.orgId,
        siteId: input.siteId ?? null,
        inboxThreadId: input.inboxThreadId ?? null,
        contextNodeId: input.contextNodeId ?? null,
        createdByRunId: input.createdByRunId ?? null,
        actionType: input.actionType,
        payloadJson: input.payloadJson,
        payloadPreview: input.payloadPreview ?? null,
        payloadHash: hashPayload(input.payloadJson),
        riskLevel: input.riskLevel ?? 'low',
        approvalState: input.approvalState ?? 'required',
        executionState: 'pending',
        policyDecisionJson: input.policyDecisionJson,
      })
      .returning();
    return row;
  });
}

export async function editIssueAction(
  id: number,
  orgId: string,
  payloadJson: unknown,
  actor: Actor,
): Promise<IssueActionRow | null> {
  const [row] = await db
    .update(issueActions)
    .set({
      payloadJson,
      payloadHash: hashPayload(payloadJson),
      approvalState: 'required',
      executionState: 'pending',
      approvedByEmail: null,
      approvedAt: null,
      editedByEmail: actor.type === 'human' ? (actor.ref ?? null) : null,
      editedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(and(eq(issueActions.id, id), eq(issueActions.orgId, orgId)))
    .returning();
  return row ?? null;
}

export async function approveIssueAction(
  id: number,
  orgId: string,
  actor: Actor,
): Promise<IssueActionRow | null> {
  const [row] = await db
    .update(issueActions)
    .set({
      approvalState: 'approved',
      approvedByEmail: actor.ref ?? null,
      approvedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(and(eq(issueActions.id, id), eq(issueActions.orgId, orgId)))
    .returning();
  return row ?? null;
}

export async function rejectIssueAction(
  id: number,
  orgId: string,
  actor: Actor,
  reason?: string,
): Promise<IssueActionRow | null> {
  const [row] = await db
    .update(issueActions)
    .set({
      approvalState: 'rejected',
      executionState: 'canceled',
      updatedAt: new Date(),
    })
    .where(and(eq(issueActions.id, id), eq(issueActions.orgId, orgId)))
    .returning();
  return row ?? null;
}

export async function cancelIssueAction(
  id: number,
  orgId: string,
  actor: Actor,
): Promise<IssueActionRow | null> {
  const [row] = await db
    .update(issueActions)
    .set({ executionState: 'canceled', updatedAt: new Date() })
    .where(and(eq(issueActions.id, id), eq(issueActions.orgId, orgId)))
    .returning();
  return row ?? null;
}

export async function claimExecutableAction(id: number): Promise<IssueActionRow | null> {
  const [row] = await db
    .update(issueActions)
    .set({ executionState: 'running', updatedAt: new Date() })
    .where(
      and(
        eq(issueActions.id, id),
        isNotNull(issueActions.orgId),
        eq(issueActions.executionState, 'pending'),
        inArray(issueActions.approvalState, ['not_required', 'approved']),
        sql`(${issueActions.siteId} IS NULL OR EXISTS (
        SELECT 1 FROM sites s
        WHERE s.id = ${issueActions.siteId} AND s.org_id = ${issueActions.orgId}
      ))`,
        sql`(${issueActions.inboxThreadId} IS NULL OR EXISTS (
        SELECT 1 FROM inbox_threads th
        JOIN sites s ON s.id = th.site_id
        WHERE th.id = ${issueActions.inboxThreadId} AND s.org_id = ${issueActions.orgId}
      ))`,
        sql`(${issueActions.contextNodeId} IS NULL OR EXISTS (
        SELECT 1 FROM site_context_nodes node
        JOIN sites s ON s.id = node.site_id
        WHERE node.id = ${issueActions.contextNodeId} AND s.org_id = ${issueActions.orgId}
      ))`,
        sql`(${issueActions.createdByRunId} IS NULL OR EXISTS (
        SELECT 1 FROM agent_runs run
        WHERE run.id = ${issueActions.createdByRunId} AND run.org_id = ${issueActions.orgId}
      ))`,
      ),
    )
    .returning();
  return row ?? null;
}

// Actions awaiting human approval (approvalState='required'), REGARDLESS of
// parent. This is the discovery queue for the issue-less actions the agent
// files (e.g. apply_context_update from chat/MCP). Closes the P2-4 gap.
export async function listPendingApprovalActions(
  orgId: string,
  limit = 50,
  siteId?: number,
): Promise<IssueActionRow[]> {
  return db
    .select()
    .from(issueActions)
    .where(
      and(
        eq(issueActions.orgId, orgId),
        eq(issueActions.approvalState, 'required'),
        siteId === undefined ? undefined : eq(issueActions.siteId, siteId),
      ),
    )
    .orderBy(asc(issueActions.id))
    .limit(limit);
}

export async function getIssueActionForOrg(
  id: number,
  orgId: string,
): Promise<IssueActionRow | null> {
  const [row] = await db
    .select()
    .from(issueActions)
    .where(and(eq(issueActions.id, id), eq(issueActions.orgId, orgId)));
  return row ?? null;
}

// Actions cleared for execution but not yet claimed: approved (or auto-approved)
// and still pending. The async runner drains these FIFO; claimExecutableAction's
// CAS makes the per-action claim race-safe, so this list may be slightly stale.
export async function listPendingExecutableActions(limit = 20): Promise<IssueActionRow[]> {
  return db
    .select()
    .from(issueActions)
    .where(
      and(
        isNotNull(issueActions.orgId),
        eq(issueActions.executionState, 'pending'),
        inArray(issueActions.approvalState, ['not_required', 'approved']),
      ),
    )
    .orderBy(asc(issueActions.id))
    .limit(limit);
}
