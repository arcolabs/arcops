import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { withAuth } from '@/lib/withAuth';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { listBingConnections } from '@/lib/bing';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  return res.status(200).json({ connections: await listBingConnections(actor.orgId) });
});

export const Route = createFileRoute('/api/bing/connections/')({
  server: { handlers: allMethods(routeHandler) },
});
