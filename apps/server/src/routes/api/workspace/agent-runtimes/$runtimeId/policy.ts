import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { AGENT_RUNTIME_DISPATCH_POLICIES } from '@/db/schema';
import { allMethods } from '@/server/next-shim';
import { badRequest, jsonError, methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { updateAgentRuntimeDispatchPolicy } from '@/lib/agent-jobs';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

const policyBodySchema = z
  .object({
    dispatch_policy: z.enum(AGENT_RUNTIME_DISPATCH_POLICIES),
    allowed_dispatcher_user_ids: z.array(z.string().trim().min(1)).max(200).optional(),
    preview: z.boolean().optional(),
  })
  .strict();

function parsePreviewQuery(raw: unknown): boolean {
  const val = Array.isArray(raw) ? raw[0] : raw;
  return val === '1' || val === 'true' || val === true;
}

export const workspaceRuntimePolicyHandler = withApiErrorBoundary(async function handler(
  req: any,
  res: any,
) {
  if (req.method !== 'PATCH') return methodNotAllowed(res, ['PATCH']);

  if (req.shareLink) {
    return jsonError(res, {
      code: 'share_link_forbidden',
      message: 'Shared report links cannot update agent runtime policies.',
      httpStatus: 403,
    });
  }
  if (req.apiKey || req.user?.viaToken || !req.user?.viaSession || !req.user?.baUserId) {
    return jsonError(res, {
      code: 'browser_session_required',
      message: 'An authenticated browser session is required to update runtime policies.',
      httpStatus: 403,
    });
  }

  const runtimeId = Number(req.params?.runtimeId ?? req.query?.runtimeId);
  if (!Number.isSafeInteger(runtimeId) || runtimeId <= 0) {
    return badRequest(res, {
      code: 'invalid_runtime_id',
      message: 'Invalid agent runtime id.',
    });
  }

  const parsed = policyBodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return badRequest(res, {
      code: 'invalid_runtime_policy_payload',
      message: parsed.error.issues[0]?.message ?? 'Invalid runtime policy payload.',
    });
  }

  const preview = parsed.data.preview === true || parsePreviewQuery(req.query?.preview);

  return withTenant(req, res, async (tdb) => {
    const result = await updateAgentRuntimeDispatchPolicy(systemDb, {
      orgId: tdb.orgId,
      runtimeId,
      actorUserId: req.user.baUserId,
      dispatchPolicy: parsed.data.dispatch_policy,
      allowedDispatcherUserIds: parsed.data.allowed_dispatcher_user_ids,
      preview,
    });

    if (!result.preview) {
      void logAudit({
        user: req.user,
        req,
        action: 'agent_runtime.policy_updated',
        targetType: 'agent_runtime',
        targetId: String(runtimeId),
        metadata: {
          dispatch_policy: result.runtime.dispatchPolicy,
          allowed_dispatcher_user_ids: result.runtime.allowedDispatcherUserIds,
          affected_jobs_count: result.affected_jobs_count,
          affected_issue_ids: result.affected_issue_ids,
        },
      });
    }

    return res.status(200).json(result);
  });
});

export const routeHandler = withAuthOrToken(workspaceRuntimePolicyHandler, {
  requiredScope: 'read',
});

export const Route = createFileRoute('/api/workspace/agent-runtimes/$runtimeId/policy')({
  server: { handlers: allMethods(routeHandler) },
});
