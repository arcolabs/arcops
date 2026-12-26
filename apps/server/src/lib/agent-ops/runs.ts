import { and, eq, sql } from 'drizzle-orm';

import { db } from '@/lib/db';
import { agentConversations, agentEvents, agentRuns, agentSources } from '@/db/schema';
import type { RiskLevel } from './types';

export type AgentRunRow = typeof agentRuns.$inferSelect;

export type StartAgentRunInput = {
  orgId: string;
  eventId?: number | null;
  workflowType: string;
  siteId?: number | null;
  threadId?: number | null;
  attempt?: number;
  model?: string | null;
  promptVersion?: string | null;
  inputSummary?: string | null;
  contextRefsJson?: unknown;
  riskLevel?: RiskLevel;
  confidence?: number | null;
  sdkSessionRef?: string | null;
};

export async function startAgentRun(input: StartAgentRunInput): Promise<AgentRunRow> {
  return db.transaction(async (tx) => {
    let eventSiteId: number | null = null;
    if (input.eventId != null) {
      const [event] = await tx
        .select({
          id: agentEvents.id,
          siteId: agentEvents.siteId,
          sourceSiteId: agentSources.siteId,
        })
        .from(agentEvents)
        .leftJoin(agentSources, eq(agentSources.id, agentEvents.sourceId))
        .where(and(eq(agentEvents.id, input.eventId), eq(agentEvents.orgId, input.orgId)));
      if (!event) throw new Error('agent_event_not_in_org');
      eventSiteId = event.siteId ?? event.sourceSiteId;
      if (input.siteId != null && eventSiteId !== input.siteId) {
        throw new Error('agent_run_event_site_mismatch');
      }
    }

    let threadSiteId: number | null = null;
    if (input.threadId != null) {
      const [thread] = await tx
        .select({ siteId: agentConversations.siteId })
        .from(agentConversations)
        .where(
          and(eq(agentConversations.id, input.threadId), eq(agentConversations.orgId, input.orgId)),
        );
      if (!thread || thread.siteId == null) throw new Error('agent_thread_not_in_org_site');
      threadSiteId = thread.siteId;
      if (input.siteId != null && input.siteId !== threadSiteId) {
        throw new Error('agent_run_thread_site_mismatch');
      }
      if (eventSiteId != null && eventSiteId !== threadSiteId) {
        throw new Error('agent_run_event_thread_site_mismatch');
      }
    }

    const resolvedSiteId = input.siteId ?? threadSiteId ?? eventSiteId;
    if (resolvedSiteId != null) {
      const locked = (await tx.execute(sql`
        SELECT id FROM sites
        WHERE id = ${resolvedSiteId} AND org_id = ${input.orgId}
        FOR SHARE
      `)) as unknown as { id: number }[];
      if (locked.length === 0) throw new Error('agent_run_site_not_in_org');
    }

    const [row] = await tx
      .insert(agentRuns)
      .values({
        orgId: input.orgId,
        eventId: input.eventId ?? null,
        workflowType: input.workflowType,
        siteId: resolvedSiteId,
        threadId: input.threadId ?? null,
        attempt: input.attempt ?? 1,
        model: input.model ?? null,
        promptVersion: input.promptVersion ?? null,
        inputSummary: input.inputSummary ?? null,
        contextRefsJson: input.contextRefsJson,
        riskLevel: input.riskLevel ?? 'low',
        confidence: input.confidence ?? null,
        sdkSessionRef: input.sdkSessionRef ?? null,
        status: 'running',
        startedAt: new Date(),
      })
      .returning();
    return row;
  });
}

export async function completeAgentRun(
  id: number,
  orgId: string,
  output: { outputJson?: unknown; riskLevel?: RiskLevel; confidence?: number | null } = {},
): Promise<AgentRunRow | null> {
  const [row] = await db
    .update(agentRuns)
    .set({
      outputJson: output.outputJson,
      riskLevel: output.riskLevel,
      confidence: output.confidence,
      status: 'succeeded',
      error: null,
      finishedAt: new Date(),
    })
    .where(and(eq(agentRuns.id, id), eq(agentRuns.orgId, orgId)))
    .returning();
  return row ?? null;
}

export async function failAgentRun(
  id: number,
  orgId: string,
  error: unknown,
): Promise<AgentRunRow | null> {
  const [row] = await db
    .update(agentRuns)
    .set({
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
      finishedAt: new Date(),
    })
    .where(and(eq(agentRuns.id, id), eq(agentRuns.orgId, orgId)))
    .returning();
  return row ?? null;
}
