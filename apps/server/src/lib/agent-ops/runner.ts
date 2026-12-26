import { listPendingExecutableActions } from './actions';
import { executeAction } from './executor';

// Drains the "approved + pending" action queue. This is what makes approval
// asynchronous: approving an action only flips approvalState; the card's
// drop into the In-progress column returns immediately, and this background
// runner (instrumentation.ts) picks the action up on its next tick and runs it.
//
// Sequential on purpose — actions hit external services (Lark, email, Stripe)
// and carry their own per-type rate limits; parallelising here would just
// trip those. claimExecutableAction's CAS means a stale list entry already
// claimed by a prior tick resolves to not_claimed and is skipped.
const BATCH = 20;

export type AgentActionRunResult = {
  processed: number;
  succeeded: number;
  failed: number;
  skipped: number;
};

export async function runPendingAgentActions(): Promise<AgentActionRunResult> {
  const pending = await listPendingExecutableActions(BATCH);
  let succeeded = 0;
  let failed = 0;
  let skipped = 0;
  for (const action of pending) {
    const result = await executeAction(action.id, 'agent-runner');
    if (result.status === 'succeeded') succeeded += 1;
    else if (result.status === 'failed') failed += 1;
    else skipped += 1; // not_claimed — taken by another tick or state changed
  }
  return { processed: pending.length, succeeded, failed, skipped };
}
