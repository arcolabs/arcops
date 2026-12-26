import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import {
  disconnectWorkspaceConnection,
  GscOAuthRevokeError,
  presentWorkspaceConnection,
} from '@/lib/gsc';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  const connectionUid = String(req.query.connectionUid);
  try {
    const result = await disconnectWorkspaceConnection(
      actor.orgId,
      connectionUid,
      req.user?.email || actor.baUserId,
    );
    if (!result) return res.status(404).json({ error: 'Google workspace connection not found' });
    return res.status(200).json({
      connection: presentWorkspaceConnection(result.connection),
      provider_revoke: result.providerRevoke,
    });
  } catch (error) {
    if (error instanceof GscOAuthRevokeError) {
      return res.status(503).json({
        error: 'Google OAuth revocation is pending. Retry disconnect.',
        code: 'oauth_revoke_pending',
      });
    }
    throw error;
  }
});

export const Route = createFileRoute('/api/gsc/connections/$connectionUid/disconnect')({
  server: { handlers: allMethods(routeHandler) },
});
