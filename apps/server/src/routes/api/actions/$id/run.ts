import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { executeAction } from '@/lib/agent-ops/executor';
import { getIssueActionForOrg } from '@/lib/agent-ops/actions';
import { parseId } from '@/lib/agent-ops/api';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { ApiError, sendApiError, withApiErrorBoundary } from '@/lib/api-error';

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

    const result = await executeAction(actionId, (req as any).user?.email ?? 'api');
    if (result.status === 'not_claimed') {
      return sendApiError(
        res,
        new ApiError({
          code: 'action_not_executable',
          httpStatus: 409,
          message: 'Action is not executable in its current state.',
          detail: { action_id: actionId },
        }),
      );
    }
    if (result.status === 'succeeded') {
      // Success-path JSON is unchanged: { status, action, result }.
      return res.status(200).json(result);
    }
    // result.status === 'failed'. result.error is the tool/executor error
    // string - the executor flattens err.message, which preserves reasons like
    // 'cf_send_failed: email.sending.error.email.invalid' or 'rate_limited:...'.
    // Classify it into the envelope so the caller gets code + semantic status +
    // the real reason (detail.upstream / detail.error) instead of an opaque 500.
    return sendApiError(res, result.cause ?? result.error, {
      logLabel: 'actions run',
      fallbackCode: 'action_failed',
      logContext: { action_id: actionId, action_type: result.action?.actionType },
    });
  },
  {
    fallbackCode: 'internal',
    logLabel: 'actions run',
    logContext: (req) => ({ action_id: req.query.id, operator: req.user?.email }),
  },
);

const routeHandler = withAuthOrToken(handler, { requiredScope: 'send' });

export const Route = createFileRoute('/api/actions/$id/run')({
  server: { handlers: allMethods(routeHandler) },
});
