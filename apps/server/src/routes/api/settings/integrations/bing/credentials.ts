import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { withAuth } from '@/lib/withAuth';
import {
  getBingOAuthCredentials,
  saveBingOAuthCredentials,
  clearBingOAuthCredentials,
} from '@/lib/bing';
import { platformAdminRequired, requirePlatformAdminActor } from '@/lib/org-admin';
import { bingIntegrationErrorResponse } from '@/lib/bing-http';

const routeHandler = withAuth(async function handler(req, res) {
  const actor = await requirePlatformAdminActor(req);
  if (!actor) return platformAdminRequired(res);
  try {
    if (req.method === 'GET') {
      const { clientId, clientSecret } = await getBingOAuthCredentials();
      return res.status(200).json({
        configured: Boolean(clientId && clientSecret),
        clientIdMasked: clientId ? `${clientId.slice(0, 8)}…${clientId.slice(-4)}` : null,
        hasSecret: Boolean(clientSecret),
      });
    }
    if (req.method === 'POST') {
      const clientId = typeof req.body?.clientId === 'string' ? req.body.clientId : '';
      const clientSecret = typeof req.body?.clientSecret === 'string' ? req.body.clientSecret : '';
      await saveBingOAuthCredentials({
        clientId,
        clientSecret,
        actor: { userId: req.user?.userId ?? null, email: req.user?.email || actor.baUserId },
      });
      return res.status(200).json({ ok: true });
    }
    if (req.method === 'DELETE') {
      await clearBingOAuthCredentials({
        actor: { userId: req.user?.userId ?? null, email: req.user?.email || actor.baUserId },
      });
      return res.status(200).json({ ok: true });
    }
    res.setHeader('Allow', 'GET, POST, DELETE');
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (error) {
    return bingIntegrationErrorResponse(res, error);
  }
});

export const Route = createFileRoute('/api/settings/integrations/bing/credentials')({
  server: { handlers: allMethods(routeHandler) },
});
