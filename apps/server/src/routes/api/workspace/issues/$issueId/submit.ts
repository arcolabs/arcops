import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { badRequest, methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { withTenant } from '@/lib/db/tenant';
import { validatePrUrl } from '@/lib/ops-issues';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

export const workspaceIssueSubmitHandler = withApiErrorBoundary(async function handler(
  req: any,
  res: any,
) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);

  const issueId = String(req.query?.issueId ?? req.params?.issueId ?? '');
  const body = req.body ?? {};

  let prUrl: string | null | undefined;
  if (body.pr_url !== undefined) {
    if (body.pr_url === null || (typeof body.pr_url === 'string' && body.pr_url.trim() === '')) {
      prUrl = null;
    } else {
      const checked = validatePrUrl(body.pr_url);
      if (!checked.ok) {
        return badRequest(res, {
          code: 'invalid_pr_url',
          message: checked.error,
        });
      }
      prUrl = checked.value;
    }
  }

  const resolutionNote =
    body.resolution_note === undefined
      ? undefined
      : typeof body.resolution_note === 'string'
        ? body.resolution_note.slice(0, 4000)
        : null;

  const runVerify = body.run_verify === undefined ? true : Boolean(body.run_verify);
  const markResolved = body.mark_resolved === undefined ? false : Boolean(body.mark_resolved);

  return withTenant(req, res, async (tdb) => {
    const result = await tdb.submitOpsIssue(issueId, {
      prUrl,
      resolutionNote,
      runVerify,
      markResolved,
      claimedByType: req.apiKey ? 'agent_cli' : 'human',
      claimedByLabel: req.user?.email ?? null,
    });
    void logAudit({
      user: req.user,
      req,
      siteId: result.issue.site_id,
      action: 'ops_issue.submitted',
      targetType: 'ops_issue',
      targetId: String(result.issue.id),
      metadata: { status: result.issue.status, pr_url: result.issue.pr_url },
    });
    return res.status(200).json(result);
  });
});

export const routeHandler = withAuthOrToken(workspaceIssueSubmitHandler, {
  requiredScope: 'write',
});

export const Route = createFileRoute('/api/workspace/issues/$issueId/submit')({
  server: { handlers: allMethods(routeHandler) },
});
