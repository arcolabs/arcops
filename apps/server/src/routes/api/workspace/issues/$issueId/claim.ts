import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { badRequest, methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { withTenant } from '@/lib/db/tenant';
import { OPS_ISSUE_CLAIMED_BY_TYPES, type OpsIssueClaimedByType } from '@/lib/ops-issues';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

export const workspaceIssueClaimHandler = withApiErrorBoundary(async function handler(
  req: any,
  res: any,
) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);

  const issueId = String(req.query?.issueId ?? req.params?.issueId ?? '');
  const body = req.body ?? {};
  const defaultType: OpsIssueClaimedByType = req.apiKey ? 'agent_cli' : 'human';
  const claimedByType = (body.claimed_by_type ?? defaultType) as OpsIssueClaimedByType;
  if (!OPS_ISSUE_CLAIMED_BY_TYPES.includes(claimedByType)) {
    return badRequest(res, {
      code: 'invalid_claimed_by_type',
      message: `claimed_by_type must be one of ${OPS_ISSUE_CLAIMED_BY_TYPES.join(', ')}.`,
    });
  }
  const claimedByLabel =
    typeof body.claimed_by_label === 'string' && body.claimed_by_label.trim()
      ? body.claimed_by_label.trim().slice(0, 120)
      : (req.user?.email ?? null);

  return withTenant(req, res, async (tdb) => {
    const issue = await tdb.claimOpsIssue(issueId, {
      claimedByType,
      claimedByLabel,
    });
    void logAudit({
      user: req.user,
      req,
      siteId: issue.site_id,
      action: 'ops_issue.claimed',
      targetType: 'ops_issue',
      targetId: String(issue.id),
      metadata: {
        claimed_by_type: issue.claimed_by_type,
        claimed_by_label: issue.claimed_by_label,
      },
    });
    return res.status(200).json({ issue });
  });
});

export const routeHandler = withAuthOrToken(workspaceIssueClaimHandler, {
  requiredScope: 'write',
});

export const Route = createFileRoute('/api/workspace/issues/$issueId/claim')({
  server: { handlers: allMethods(routeHandler) },
});
