import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { actorFromRequest, methodNotAllowed, parseId } from '@/lib/agent-ops/api';
import { rejectIssueAction } from '@/lib/agent-ops/actions';
import { withAuth } from '@/lib/withAuth';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  const actionId = parseId(req.query.id);
  if (!actionId) return res.status(400).json({ error: 'Invalid action id' });
  if (!(await requireCurrentOrgAdminActor(req))) return workspaceAdminRequired(res);

  const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
  const action = await rejectIssueAction(actionId, req.org.orgId, actorFromRequest(req), reason);
  if (!action) return res.status(404).json({ error: 'Action not found' });
  return res.status(200).json({ action });
});

export const Route = createFileRoute('/api/actions/$id/reject')({
  server: { handlers: allMethods(routeHandler) },
});
