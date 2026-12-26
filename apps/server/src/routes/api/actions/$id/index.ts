import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { actorFromRequest, methodNotAllowed, parseId } from '@/lib/agent-ops/api';
import { cancelIssueAction, editIssueAction, getIssueActionForOrg } from '@/lib/agent-ops/actions';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    const actionId = parseId(req.query.id);
    if (!actionId) return res.status(400).json({ error: 'Invalid action id' });

    if (req.method === 'GET') {
      const action = await getIssueActionForOrg(actionId, req.org.orgId);
      if (!action) return res.status(404).json({ error: 'Action not found' });
      return res.status(200).json({ action });
    }

    if (req.method === 'PATCH' || req.method === 'PUT') {
      const body = req.body ?? {};
      if (body.payloadJson === undefined)
        return res.status(400).json({ error: 'payloadJson is required' });
      const action = await editIssueAction(
        actionId,
        req.org.orgId,
        body.payloadJson,
        actorFromRequest(req),
      );
      if (!action) return res.status(404).json({ error: 'Action not found' });
      return res.status(200).json({ action });
    }

    if (req.method === 'DELETE') {
      const action = await cancelIssueAction(actionId, req.org.orgId, actorFromRequest(req));
      if (!action) return res.status(404).json({ error: 'Action not found' });
      return res.status(200).json({ action });
    }

    return methodNotAllowed(res, ['GET', 'PATCH', 'PUT', 'DELETE']);
  },
  { requiredScope: { GET: 'read', PATCH: 'write', PUT: 'write', DELETE: 'write' } },
);

export const Route = createFileRoute('/api/actions/$id/')({
  server: { handlers: allMethods(routeHandler) },
});
