import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { platformAdminRequired, requirePlatformAdminActor } from '@/lib/org-admin';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!(await requirePlatformAdminActor(req))) {
    return platformAdminRequired(res);
  }

  // The pre-workspace singleton is retained for inventory and explicit
  // disconnect only. New OAuth grants must be attached to a workspace so an
  // old cookie cannot mint an unmanaged cross-tenant credential.
  return res.status(410).json({
    error: 'Legacy Google connection flow is retired. Connect from a workspace.',
    code: 'legacy_gsc_retired',
  });
});

export const Route = createFileRoute('/api/settings/integrations/gsc/connect')({
  server: { handlers: allMethods(routeHandler) },
});
