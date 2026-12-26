import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import {
  checkWorkspaceConnectionHealth,
  getWorkspaceConnectionByUid,
  presentWorkspaceConnection,
} from '@/lib/gsc';
import { logAudit } from '@/lib/audit';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  const connectionUid = String(req.query.connectionUid);
  const existing = await getWorkspaceConnectionByUid(actor.orgId, connectionUid);
  if (!existing) return res.status(404).json({ error: 'Google workspace connection not found' });
  try {
    const row = await checkWorkspaceConnectionHealth(actor.orgId, connectionUid);
    if (!row) return res.status(404).json({ error: 'Google workspace connection not found' });
    void logAudit({
      req,
      action: 'gsc.workspace_connection_health_checked',
      targetType: 'gsc_workspace_connection',
      targetId: row.id,
      metadata: { result: row.lastHealthStatus ?? 'unknown' },
    });
    return res.status(200).json({ connection: presentWorkspaceConnection(row) });
  } catch {
    const row = await getWorkspaceConnectionByUid(actor.orgId, connectionUid);
    return res.status(502).json({
      error: 'Google workspace connection health check failed',
      connection: presentWorkspaceConnection(row),
    });
  }
});

export const Route = createFileRoute('/api/gsc/connections/$connectionUid/health')({
  server: { handlers: allMethods(routeHandler) },
});
