import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { withAuth } from '@/lib/withAuth';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { disconnectYandexConnection } from '@/lib/yandex';
import { yandexIntegrationErrorResponse } from '@/lib/yandex-http';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST' && req.method !== 'DELETE') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  try {
    const uid = typeof req.query.connectionUid === 'string' ? req.query.connectionUid : '';
    const disconnected = await disconnectYandexConnection({
      orgId: actor.orgId,
      connectionUid: uid,
      actor: { userId: req.user?.userId ?? null, email: req.user?.email || actor.baUserId },
    });
    if (!disconnected) return res.status(404).json({ error: 'Connection not found' });
    return res.status(200).json({ ok: true, provider_revoke: 'provider_console_required' });
  } catch (error) {
    return yandexIntegrationErrorResponse(res, error);
  }
});

export const Route = createFileRoute('/api/yandex/connections/$connectionUid/disconnect')({
  server: { handlers: allMethods(routeHandler) },
});
