import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { listPendingApprovalActions } from '@/lib/agent-ops/actions';

// Discovery queue for actions awaiting human approval — including the issue-less
// ones the agent files (apply_context_update from chat/MCP) that the legacy
// issue-centric UI never showed. `siteId` narrows Product-owned projections
// without making the browser fetch and filter the whole Workspace queue.
// GET /api/actions?status=required[&siteId=123].
// The approve/reject endpoints already exist at /api/actions/[id]/{approve,reject}.

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return res.status(405).json({ error: 'Method not allowed' });
    }
    const siteId = req.query.siteId === undefined ? undefined : Number(req.query.siteId);
    if (siteId !== undefined && (!Number.isInteger(siteId) || siteId <= 0)) {
      return res.status(400).json({ error: 'Invalid site id' });
    }
    // Only 'required' is supported for now (the queue humans act on).
    const actions = await listPendingApprovalActions(req.org.orgId, 50, siteId);
    return res.status(200).json({ actions });
  },
  { requiredScope: { GET: 'read' } },
);

export const Route = createFileRoute('/api/actions/')({
  server: { handlers: allMethods(routeHandler) },
});
