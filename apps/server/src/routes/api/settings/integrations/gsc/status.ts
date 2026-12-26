import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { getConnection } from '@/lib/gsc';
import { platformAdminRequired, requirePlatformAdminActor } from '@/lib/org-admin';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!(await requirePlatformAdminActor(req))) {
    return platformAdminRequired(res);
  }
  const conn = await getConnection();
  if (!conn) return res.status(200).json({ connected: false });
  return res.status(200).json({
    connected: true,
    email: conn.googleEmail,
    connectedAt: conn.connectedAt,
    lastError: conn.lastError,
  });
});

export const Route = createFileRoute('/api/settings/integrations/gsc/status')({
  server: { handlers: allMethods(routeHandler) },
});
