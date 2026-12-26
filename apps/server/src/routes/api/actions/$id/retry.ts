import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { parseId } from '@/lib/agent-ops/api';
import { retryAction } from '@/lib/agent-ops/executor';
import { getIssueActionForOrg } from '@/lib/agent-ops/actions';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { ApiError, sendApiError, withApiErrorBoundary } from '@/lib/api-error';

// Re-arm a failed action: retryAction flips executionState back to pending
// (only if the tool is retryable and under MAX_RETRY_ATTEMPTS), then the
// background runner picks it up - same async path as a fresh approval.
const handler = withApiErrorBoundary(
  async function handler(req, res) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return sendApiError(
        res,
        new ApiError({
          code: 'method_not_allowed',
          httpStatus: 405,
          message: 'Method not allowed. POST is required.',
          detail: { allow: ['POST'] },
        }),
      );
    }
    const actionId = parseId(req.query.id);
    if (!actionId)
      return sendApiError(
        res,
        new ApiError({ code: 'invalid_action_id', httpStatus: 400, message: 'Invalid action id.' }),
      );
    if (!(await getIssueActionForOrg(actionId, req.org.orgId))) {
      return sendApiError(
        res,
        new ApiError({ code: 'action_not_found', httpStatus: 404, message: 'Action not found.' }),
      );
    }

    const action = await retryAction(actionId);
    if (!action) {
      return sendApiError(
        res,
        new ApiError({
          code: 'action_not_retryable',
          httpStatus: 409,
          message:
            'Action is not retryable (not retryable, already terminal, or max attempts reached).',
          detail: { action_id: actionId },
        }),
      );
    }
    // Success-path JSON is unchanged: { action }.
    return res.status(200).json({ action });
  },
  {
    fallbackCode: 'internal',
    logLabel: 'actions retry',
    logContext: (req) => ({ action_id: req.query.id, operator: req.user?.email }),
  },
);

const routeHandler = withAuthOrToken(handler, { requiredScope: 'send' });

export const Route = createFileRoute('/api/actions/$id/retry')({
  server: { handlers: allMethods(routeHandler) },
});
