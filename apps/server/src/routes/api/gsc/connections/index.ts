import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { listWorkspaceConnectionsWithCounts } from '@/lib/gsc';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  const connections = await listWorkspaceConnectionsWithCounts(actor.orgId);
  return res.status(200).json({
    connections,
  });
});

export const Route = createFileRoute('/api/gsc/connections/')({
  server: { handlers: allMethods(routeHandler) },
});
