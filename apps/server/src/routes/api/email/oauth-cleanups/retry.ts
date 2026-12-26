import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { retryEmailOAuthCleanups } from '@/lib/email-integrations/connections';
import { EmailIntegrationError } from '@/lib/email-integrations/contracts';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  try {
    await retryEmailOAuthCleanups(actor.orgId, req.user?.email || actor.baUserId);
    return res.status(200).json({ ok: true, provider_revoke: 'completed' });
  } catch (error) {
    if (error instanceof EmailIntegrationError && error.code === 'oauth_revoke_pending') {
      return res.status(503).json({
        error: 'Email OAuth cleanup revocation is pending. Retry cleanup.',
        code: 'oauth_revoke_pending',
      });
    }
    throw error;
  }
});

export const Route = createFileRoute('/api/email/oauth-cleanups/retry')({
  server: { handlers: allMethods(routeHandler) },
});
