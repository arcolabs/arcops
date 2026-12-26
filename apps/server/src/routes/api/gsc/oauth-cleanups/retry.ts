import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { GscOAuthRevokeError, retryGscOAuthCleanups } from '@/lib/gsc';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  try {
    await retryGscOAuthCleanups(actor.orgId, req.user?.email || actor.baUserId);
    return res.status(200).json({ ok: true, provider_revoke: 'completed' });
  } catch (error) {
    if (error instanceof GscOAuthRevokeError) {
      return res.status(503).json({
        error: 'Google OAuth cleanup revocation is pending. Retry cleanup.',
        code: 'oauth_revoke_pending',
      });
    }
    throw error;
  }
});

export const Route = createFileRoute('/api/gsc/oauth-cleanups/retry')({
  server: { handlers: allMethods(routeHandler) },
});
