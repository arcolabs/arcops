import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { badRequest, methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { listThreadDraftJobs } from '@/lib/agent-jobs';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

export function createListDraftJobsHandler(
  deps: {
    db?: typeof systemDb;
    verifySiteAccess?: (req: any, res: any, siteId: number) => Promise<string | undefined>;
  } = {},
) {
  const db = deps.db ?? systemDb;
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
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);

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

    const jobs = await listThreadDraftJobs(db, { orgId, siteId, threadId });
    return res.status(200).json({ jobs });
  });
}

export const handler = createListDraftJobsHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: 'read',
  requireFeature: 'unified_inbox',
  allowAgentRuntime: true,
});

export const Route = createFileRoute('/api/sites/$id/inbox/threads/$threadId/draft-jobs')({
  server: { handlers: allMethods(routeHandler) },
});
