import { eq, sql } from 'drizzle-orm';

import { db } from '@/lib/db';
import { agentActionAttempts, issueActions } from '@/db/schema';
import { rateLimit } from '@/lib/rate-limit';
import { claimExecutableAction, type IssueActionRow } from './actions';
import { getTool } from './tools';

export type ExecuteActionResult =
  | { status: 'succeeded'; action: IssueActionRow; result: unknown }
  | { status: 'failed'; action: IssueActionRow; error: string; cause?: unknown }
  | { status: 'not_claimed' };

const MAX_RETRY_ATTEMPTS = 3;

async function nextAttemptNumber(actionId: number): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`COUNT(*)::int` })
    .from(agentActionAttempts)
    .where(eq(agentActionAttempts.actionId, actionId));
  return Number(row?.n ?? 0) + 1;
}

function enforceActionRateLimits(action: IssueActionRow) {
  // The direct org owner is the action blast-radius boundary. Site-level
  // guards below remain narrower limits for email delivery.
  const actionScope = `org:${action.orgId}`;
  const global = rateLimit(`agent-action:${action.actionType}:${actionScope}`, {
    limit: 100,
    windowMs: 60 * 60 * 1000,
  });
  if (!global.allowed) throw new Error(`rate_limited:action:${action.actionType}`);

  if (action.actionType !== 'send_email_reply') return;
  const siteId = action.siteId;
  const threadId = action.inboxThreadId;
  if (siteId != null) {
    const site = rateLimit(`agent-email-reply:site:${siteId}`, {
      limit: 10,
      windowMs: 60 * 60 * 1000,
    });
    if (!site.allowed) throw new Error(`rate_limited:email_reply_site:${siteId}`);
  }
  if (siteId != null && threadId != null) {
    const thread = rateLimit(`agent-email-reply:thread:${siteId}:${threadId}`, {
      limit: 2,
      windowMs: 60 * 60 * 1000,
    });
    if (!thread.allowed) throw new Error(`rate_limited:email_reply_thread:${threadId}`);
  }
}

async function attemptCount(actionId: number): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`COUNT(*)::int` })
    .from(agentActionAttempts)
    .where(eq(agentActionAttempts.actionId, actionId));
  return Number(row?.n ?? 0);
}

export async function retryAction(actionId: number): Promise<IssueActionRow | null> {
  const [action] = await db.select().from(issueActions).where(eq(issueActions.id, actionId));
  if (!action || action.executionState !== 'failed') return null;
  const tool = getTool(action.actionType);
  if (!tool.retryable) return null;
  if ((await attemptCount(action.id)) >= MAX_RETRY_ATTEMPTS) return null;

  const [updated] = await db
    .update(issueActions)
    .set({ executionState: 'pending', resultJson: null, updatedAt: new Date() })
    .where(eq(issueActions.id, action.id))
    .returning();
  return updated ?? null;
}

export async function executeAction(
  actionId: number,
  actor = 'agent-executor',
): Promise<ExecuteActionResult> {
  const action = await claimExecutableAction(actionId);
  if (!action) return { status: 'not_claimed' };

  const attemptNumber = await nextAttemptNumber(action.id);
  const [attempt] = await db
    .insert(agentActionAttempts)
    .values({
      actionId: action.id,
      attemptNumber,
      status: 'running',
      startedAt: new Date(),
    })
    .returning();

  const tool = getTool(action.actionType);

  try {
    tool.validatePayload(action.payloadJson);
    if (tool.sideEffect && action.approvalState === 'not_required') {
      enforceActionRateLimits(action);
    }
    const result = await tool.execute(action.payloadJson, {
      actionId: action.id,
      orgId: action.orgId,
      runId: action.createdByRunId,
      actor,
      siteId: action.siteId,
      inboxThreadId: action.inboxThreadId,
      contextNodeId: action.contextNodeId,
      approvalState: action.approvalState,
    });

    await db
      .update(agentActionAttempts)
      .set({ status: 'succeeded', resultJson: result, finishedAt: new Date() })
      .where(eq(agentActionAttempts.id, attempt.id));

    const [updated] = await db
      .update(issueActions)
      .set({
        executionState: 'succeeded',
        resultJson: result,
        executedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(issueActions.id, action.id))
      .returning();

    return { status: 'succeeded', action: updated, result };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await db
      .update(agentActionAttempts)
      .set({ status: 'failed', error: message, finishedAt: new Date() })
      .where(eq(agentActionAttempts.id, attempt.id));

    const [updated] = await db
      .update(issueActions)
      .set({
        executionState: 'failed',
        resultJson: { error: message },
        updatedAt: new Date(),
      })
      .where(eq(issueActions.id, action.id))
      .returning();

    // Keep the original error available to the synchronous API caller for
    // server-side logging (including its stack), without changing the
    // enumerable result shape used by the runner/workflows.
    const failure: Extract<ExecuteActionResult, { status: 'failed' }> = {
      status: 'failed',
      action: updated,
      error: message,
    };
    Object.defineProperty(failure, 'cause', { value: err, enumerable: false });
    return failure;
  }
}
