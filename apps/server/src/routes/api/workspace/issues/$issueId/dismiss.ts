import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { badRequest, methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

export const workspaceIssueDismissHandler = withApiErrorBoundary(async function handler(
  req: any,
  res: any,
) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);

  const issueId = String(req.query?.issueId ?? req.params?.issueId ?? '');
  const body = req.body ?? {};
  const reason =
    typeof body.reason === 'string' && body.reason.trim()
      ? body.reason.trim().slice(0, 2000)
      : undefined;

  let snoozeHours: number | undefined;
  if (body.snooze_hours !== undefined && body.snooze_hours !== null) {
    const parsed = Number(body.snooze_hours);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 720) {
      return badRequest(res, {
        code: 'invalid_snooze_hours',
        message: 'snooze_hours must be a number between 1 and 720.',
      });
    }
    snoozeHours = parsed;
  }

  return withTenant(req, res, async (tdb) => {
    const issue = await tdb.dismissOpsIssue(issueId, {
      reason,
      snoozeHours,
    });
    void logAudit({
      user: req.user,
      req,
      siteId: issue.site_id,
      action: snoozeHours != null ? 'ops_issue.snoozed' : 'ops_issue.dismissed',
      targetType: 'ops_issue',
      targetId: String(issue.id),
      metadata: { snooze_hours: snoozeHours ?? null, status: issue.status },
    });
    return res.status(200).json({ issue });
  });
});

export const routeHandler = withAuthOrToken(workspaceIssueDismissHandler, {
  requiredScope: 'write',
});

export const Route = createFileRoute('/api/workspace/issues/$issueId/dismiss')({
  server: { handlers: allMethods(routeHandler) },
});
