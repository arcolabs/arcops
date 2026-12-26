import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { withAuth } from '@/lib/withAuth';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { listYandexConnections, yandexIntegrationEnabled } from '@/lib/yandex';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  return res.status(200).json({
    enabled: yandexIntegrationEnabled(),
    connections: await listYandexConnections(actor.orgId),
  });
});

export const Route = createFileRoute('/api/yandex/connections/')({
  server: { handlers: allMethods(routeHandler) },
});
