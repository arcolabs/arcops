import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { assertV2Enabled } from '@/lib/email-integrations/contracts';
import { listEmailConnections } from '@/lib/email-integrations/connections';
import { emailIntegrationErrorResponse } from '@/lib/email-integrations/http';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  try {
    assertV2Enabled();
    const connections = await listEmailConnections(actor.orgId);
    return res.status(200).json({ connections });
  } catch (error) {
    return emailIntegrationErrorResponse(res, error);
  }
});

export const Route = createFileRoute('/api/email/connections/')({
  server: { handlers: allMethods(routeHandler) },
});
