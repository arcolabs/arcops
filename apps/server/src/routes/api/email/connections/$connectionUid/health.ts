import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { logAudit } from '@/lib/audit';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { assertV2Enabled } from '@/lib/email-integrations/contracts';
import { checkEmailConnectionHealth } from '@/lib/email-integrations/connections';
import { emailIntegrationErrorResponse } from '@/lib/email-integrations/http';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  try {
    assertV2Enabled();
    const connection = await checkEmailConnectionHealth(
      actor.orgId,
      String(req.query.connectionUid),
    );
    void logAudit({
      req,
      action: 'email.connection_health_checked',
      targetType: 'email_provider_connection',
      targetId: connection.connection_uid,
      metadata: { provider: connection.provider, result: connection.health.status },
    });
    return res.status(200).json({ connection });
  } catch (error) {
    return emailIntegrationErrorResponse(res, error);
  }
});

export const Route = createFileRoute('/api/email/connections/$connectionUid/health')({
  server: { handlers: allMethods(routeHandler) },
});
