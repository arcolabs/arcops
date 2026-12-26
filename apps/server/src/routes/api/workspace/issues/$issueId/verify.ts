import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

export const workspaceIssueVerifyHandler = withApiErrorBoundary(async function handler(
  req: any,
  res: any,
) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);

  const issueId = String(req.query?.issueId ?? req.params?.issueId ?? '');
  return withTenant(req, res, async (tdb) => {
    const result = await tdb.verifyOpsIssue(issueId);
    void logAudit({
      user: req.user,
      req,
      siteId: result.issue.site_id,
      action: 'ops_issue.verified',
      targetType: 'ops_issue',
      targetId: String(result.issue.id),
      metadata: { passed: result.passed, status: result.issue.status },
    });
    return res.status(200).json(result);
  });
});

export const routeHandler = withAuthOrToken(workspaceIssueVerifyHandler, {
  requiredScope: 'write',
});

export const Route = createFileRoute('/api/workspace/issues/$issueId/verify')({
  server: { handlers: allMethods(routeHandler) },
});
