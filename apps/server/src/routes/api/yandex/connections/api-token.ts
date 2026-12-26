import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { withAuth } from '@/lib/withAuth';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { saveYandexApiToken } from '@/lib/yandex';
import { yandexIntegrationErrorResponse } from '@/lib/yandex-http';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  try {
    const apiToken = typeof req.body?.api_token === 'string' ? req.body.api_token.trim() : '';
    const row = await saveYandexApiToken({
      orgId: actor.orgId,
      apiToken,
      createdByUserId: actor.baUserId,
      actor: { userId: req.user?.userId ?? null, email: req.user?.email || actor.baUserId },
    });
    return res.status(201).json({
      connection: {
        connection_uid: row.connectionUid,
        auth_mode: row.authMode,
        status: row.status,
      },
    });
  } catch (error) {
    return yandexIntegrationErrorResponse(res, error);
  }
});

export const Route = createFileRoute('/api/yandex/connections/api-token')({
  server: { handlers: allMethods(routeHandler) },
});
