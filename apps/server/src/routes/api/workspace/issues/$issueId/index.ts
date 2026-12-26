import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { getOpsIssueAgentContext } from '@/lib/agent-jobs';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

export const workspaceIssueDetailHandler = withApiErrorBoundary(async function handler(
  req: any,
  res: any,
) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);

  const issueId = String(req.query?.issueId ?? req.params?.issueId ?? '');
  return withTenant(req, res, async (tdb) => {
    const issue = await tdb.getOpsIssue(issueId);
    const agentContext = await getOpsIssueAgentContext(systemDb, {
      orgId: tdb.orgId,
      issueId: issue.id,
      siteId: issue.site_id,
      siteDomain: issue.site_domain,
      viewerUserId: req.user?.viaSession ? (req.user?.baUserId ?? null) : null,
    });
    return res.status(200).json({
      issue,
      handoff_prompt: issue.handoff_prompt,
      active_job: agentContext.active_job,
      recent_jobs: agentContext.recent_jobs,
      eligible_runtimes: agentContext.eligible_runtimes,
      blocked_runtimes: agentContext.blocked_runtimes,
    });
  });
});

export const routeHandler = withAuthOrToken(workspaceIssueDetailHandler, {
  requiredScope: 'read',
});

export const Route = createFileRoute('/api/workspace/issues/$issueId/')({
  server: { handlers: allMethods(routeHandler) },
});
