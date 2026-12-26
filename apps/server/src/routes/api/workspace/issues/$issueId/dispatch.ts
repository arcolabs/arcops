import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { allMethods } from '@/server/next-shim';
import { badRequest, jsonError, methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { dispatchFixIssueJob } from '@/lib/agent-jobs';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

const dispatchBodySchema = z
  .object({
    runtime_id: z.number().int().positive().optional(),
    action: z.enum(['dispatch', 'cancel']).optional(),
  })
  .strict();

export const workspaceIssueDispatchHandler = withApiErrorBoundary(async function handler(
  req: any,
  res: any,
) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);

  if (req.shareLink) {
    return jsonError(res, {
      code: 'share_link_forbidden',
      message: 'Shared report links cannot dispatch coding jobs.',
      httpStatus: 403,
    });
  }
  if (req.apiKey || req.user?.viaToken || !req.user?.viaSession || !req.user?.baUserId) {
    return jsonError(res, {
      code: 'browser_session_required',
      message: 'An authenticated browser session is required to dispatch coding jobs.',
      httpStatus: 403,
    });
  }

  const issueId = String(req.query?.issueId ?? req.params?.issueId ?? '');
  const parsed = dispatchBodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return badRequest(res, {
      code: 'invalid_dispatch_payload',
      message: parsed.error.issues[0]?.message ?? 'Invalid dispatch payload.',
    });
  }

  return withTenant(req, res, async (tdb) => {
    const result = await dispatchFixIssueJob(systemDb, {
      orgId: tdb.orgId,
      issueIdOrUid: issueId,
      dispatchedByUserId: req.user.baUserId,
      runtimeId: parsed.data.runtime_id ?? null,
      action: parsed.data.action ?? 'dispatch',
    });

    void logAudit({
      user: req.user,
      req,
      siteId: result.issue.site_id,
      action:
        parsed.data.action === 'cancel' ? 'ops_issue.dispatch_canceled' : 'ops_issue.dispatched',
      targetType: 'ops_issue',
      targetId: String(result.issue.id),
      metadata: {
        job_uid: result.job.job_uid,
        target_runtime_id: result.job.target_runtime_id,
        claimed_by_label: result.issue.claimed_by_label,
      },
    });

    return res.status(200).json(result);
  });
});

export const routeHandler = withAuthOrToken(workspaceIssueDispatchHandler, {
  requiredScope: { POST: 'write' },
  allowAgentRuntime: true,
});

export const Route = createFileRoute('/api/workspace/issues/$issueId/dispatch')({
  server: { handlers: allMethods(routeHandler) },
});
