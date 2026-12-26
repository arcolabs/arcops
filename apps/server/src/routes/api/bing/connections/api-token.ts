import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { withAuth } from '@/lib/withAuth';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { saveBingApiToken } from '@/lib/bing';
import { bingIntegrationErrorResponse } from '@/lib/bing-http';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  try {
    const apiToken = typeof req.body?.api_token === 'string' ? req.body.api_token.trim() : '';
    const row = await saveBingApiToken({
      orgId: actor.orgId,
      apiKey: apiToken,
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
    return bingIntegrationErrorResponse(res, error);
  }
});

export const Route = createFileRoute('/api/bing/connections/api-token')({
  server: { handlers: allMethods(routeHandler) },
});
