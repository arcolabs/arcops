import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { actorFromRequest, methodNotAllowed, parseId } from '@/lib/agent-ops/api';
import { approveIssueAction } from '@/lib/agent-ops/actions';
import { withAuth } from '@/lib/withAuth';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  const actionId = parseId(req.query.id);
  if (!actionId) return res.status(400).json({ error: 'Invalid action id' });
  if (!(await requireCurrentOrgAdminActor(req))) return workspaceAdminRequired(res);

  const action = await approveIssueAction(actionId, req.org.orgId, actorFromRequest(req));
  if (!action) return res.status(404).json({ error: 'Action not found' });
  return res.status(200).json({ action });
});

export const Route = createFileRoute('/api/actions/$id/approve')({
  server: { handlers: allMethods(routeHandler) },
});
