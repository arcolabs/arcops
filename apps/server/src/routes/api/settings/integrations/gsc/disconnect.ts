import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { deleteConnection, GscOAuthRevokeError } from '@/lib/gsc';
import { platformAdminRequired, requirePlatformAdminActor } from '@/lib/org-admin';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST' && req.method !== 'DELETE') return res.status(405).end();
  const actor = await requirePlatformAdminActor(req);
  if (!actor) {
    return platformAdminRequired(res);
  }
  try {
    const actorEmail = req.user?.email?.trim() || actor.baUserId;
    const result = await deleteConnection(actorEmail);
    return res.status(200).json({ ok: true, provider_revoke: result.providerRevoke });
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

export const Route = createFileRoute('/api/settings/integrations/gsc/disconnect')({
  server: { handlers: allMethods(routeHandler) },
});
