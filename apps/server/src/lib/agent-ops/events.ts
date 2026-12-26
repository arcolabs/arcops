import { and, eq, sql } from 'drizzle-orm';

import { db } from '@/lib/db';
import { agentEvents, agentSources } from '@/db/schema';
import type { AgentSourceType } from './types';

export type AgentEventRow = typeof agentEvents.$inferSelect;

export type UpsertAgentEventInput = {
  orgId: string;
  sourceId?: number | null;
  sourceType: AgentSourceType | string;
  siteId?: number | null;
  externalId?: string | null;
  idempotencyKey: string;
  payloadJson?: unknown;
  receivedAt?: Date;
};

export async function upsertAgentEvent(input: UpsertAgentEventInput): Promise<AgentEventRow> {
  return db.transaction(async (tx) => {
    let sourceSiteId: number | null = null;
    if (input.sourceId != null) {
      const [source] = await tx
        .select({ id: agentSources.id, siteId: agentSources.siteId })
        .from(agentSources)
        .where(and(eq(agentSources.id, input.sourceId), eq(agentSources.orgId, input.orgId)));
      if (!source) throw new Error('agent_source_not_in_org');
      sourceSiteId = source.siteId;
      if (input.siteId != null && sourceSiteId !== input.siteId) {
        throw new Error('agent_event_source_site_mismatch');
      }
    }

    const resolvedSiteId = input.siteId ?? sourceSiteId;
    if (resolvedSiteId != null) {
      const locked = (await tx.execute(sql`
        SELECT id FROM sites
        WHERE id = ${resolvedSiteId} AND org_id = ${input.orgId}
        FOR SHARE
      `)) as unknown as { id: number }[];
      if (locked.length === 0) throw new Error('agent_event_site_not_in_org');
    }

    const values: typeof agentEvents.$inferInsert = {
      orgId: input.orgId,
      sourceId: input.sourceId ?? null,
      sourceType: input.sourceType,
      siteId: input.siteId ?? null,
      externalId: input.externalId ?? null,
      idempotencyKey: input.idempotencyKey,
      payloadJson: input.payloadJson,
      receivedAt: input.receivedAt ?? new Date(),
    };

    const [inserted] = await tx
      .insert(agentEvents)
      .values(values)
      .onConflictDoNothing({ target: [agentEvents.orgId, agentEvents.idempotencyKey] })
      .returning();

    if (inserted) return inserted;

    const [existing] = await tx
      .select()
      .from(agentEvents)
      .where(
        and(
          eq(agentEvents.orgId, input.orgId),
          eq(agentEvents.idempotencyKey, input.idempotencyKey),
        ),
      );

    if (!existing) throw new Error(`agent_event_upsert_lost: ${input.idempotencyKey}`);
    return existing;
  });
}

export async function markEventProcessing(
  id: number,
  orgId: string,
): Promise<AgentEventRow | null> {
  const [row] = await db
    .update(agentEvents)
    .set({ status: 'processing', error: null })
    .where(and(eq(agentEvents.id, id), eq(agentEvents.orgId, orgId)))
    .returning();
  return row ?? null;
}

export async function markEventProcessed(id: number, orgId: string): Promise<AgentEventRow | null> {
  const [row] = await db
    .update(agentEvents)
    .set({ status: 'processed', processedAt: new Date(), error: null })
    .where(and(eq(agentEvents.id, id), eq(agentEvents.orgId, orgId)))
    .returning();
  return row ?? null;
}

export async function markEventFailed(
  id: number,
  orgId: string,
  error: unknown,
): Promise<AgentEventRow | null> {
  const [row] = await db
    .update(agentEvents)
    .set({
      status: 'failed',
      processedAt: new Date(),
      error: error instanceof Error ? error.message : String(error),
    })
    .where(and(eq(agentEvents.id, id), eq(agentEvents.orgId, orgId)))
    .returning();
  return row ?? null;
}
