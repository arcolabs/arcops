import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { agentJobs, inboxDrafts, inboxThreads } from '@/db/schema';
import type { DBOrTx } from '@/db/types';

/**
 * Atomically transitions an inbox thread to a terminal state (`closed` or `spam`),
 * clears `unreadForOps` and `snoozedUntil`, optionally persists shield classification
 * metadata, retires any unsent drafts, and cancels pending auto-triggered draft jobs
 * under a `FOR UPDATE` thread row lock.
 */
export async function retireInboxThreadInTx(
  tx: DBOrTx,
  input: {
    siteId: number;
    threadId: number;
    status: 'closed' | 'spam';
    now: Date;
    classification?: 'support' | 'marketing' | 'phishing' | 'spam' | 'auto_reply';
    classificationReason?: string | null;
    lockThread?: boolean;
  },
): Promise<void> {
  if (input.lockThread !== false) {
    await tx.execute(
      sql`SELECT id FROM inbox_threads WHERE id = ${input.threadId} AND site_id = ${input.siteId} FOR UPDATE`,
    );
  }

  await tx
    .update(inboxThreads)
    .set({
      status: input.status,
      unreadForOps: false,
      snoozedUntil: null,
      ...(input.classification !== undefined
        ? {
            classification: input.classification,
            classificationReason: input.classificationReason ?? null,
          }
        : {}),
    })
    .where(eq(inboxThreads.id, input.threadId));

  await tx
    .update(inboxDrafts)
    .set({ sentAt: input.now, approvalStatus: 'sent' })
    .where(
      and(
        eq(inboxDrafts.siteId, input.siteId),
        eq(inboxDrafts.threadId, input.threadId),
        isNull(inboxDrafts.sentAt),
      ),
    );

  await tx
    .update(agentJobs)
    .set({
      status: 'canceled',
      errorMessage: `thread_${input.status}`,
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: input.now,
    })
    .where(
      and(
        eq(agentJobs.siteId, input.siteId),
        eq(agentJobs.threadId, input.threadId),
        eq(agentJobs.status, 'queued'),
        isNotNull(agentJobs.triggerMessageId),
        eq(agentJobs.manualOverride, false),
      ),
    );
}
