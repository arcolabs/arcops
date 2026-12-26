import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { badRequest, methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { enqueueDraftReplyJob } from '@/lib/agent-jobs';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

export function createEnqueueDraftJobHandler(
  deps: {
    db?: typeof systemDb;
    verifySiteAccess?: (req: any, res: any, siteId: number) => Promise<string | undefined>;
    logAuditFn?: typeof logAudit;
  } = {},
) {
  const db = deps.db ?? systemDb;
  const auditFn = deps.logAuditFn ?? logAudit;
  const verifySite =
    deps.verifySiteAccess ??
    (async (req: any, res: any, siteId: number) => {
      let orgId: string | undefined;
      await withTenant(req, res, async (tdb) => {
        await tdb.assertSiteInOrg(siteId);
        orgId = tdb.orgId;
      });
      return orgId;
    });

  return withApiErrorBoundary(async function handler(req: any, res: any) {
    if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);

    const siteId = Number(req.query?.id ?? req.params?.id);
    const threadId = Number(req.query?.threadId ?? req.params?.threadId);
    if (
      !Number.isSafeInteger(siteId) ||
      siteId <= 0 ||
      !Number.isSafeInteger(threadId) ||
      threadId <= 0
    ) {
      return badRequest(res, {
        code: 'invalid_ids',
        message: 'Invalid site or thread id.',
      });
    }

    const orgId = await verifySite(req, res, siteId);
    if (!orgId) return;

    const { job, reused } = await enqueueDraftReplyJob(db, { orgId, siteId, threadId });
    if (!reused) {
      await auditFn({
        req,
        siteId,
        action: 'agent_job.enqueued',
        targetType: 'agent_job',
        targetId: job.job_uid,
        metadata: { thread_id: threadId, kind: job.kind },
      });
    }

    return res.status(reused ? 200 : 201).json({ job, reused });
  });
}

export const handler = createEnqueueDraftJobHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: 'write',
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/inbox/threads/$threadId/draft-job')({
  server: { handlers: allMethods(routeHandler) },
});
