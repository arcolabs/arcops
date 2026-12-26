import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import {
  getGscCredentials,
  saveGscCredentials,
  clearGscCredentials,
  getRedirectUri,
} from '@/lib/gsc';
import { logAudit } from '@/lib/audit';
import { platformAdminRequired, requirePlatformAdminActor } from '@/lib/org-admin';

const routeHandler = withAuth(async function handler(req, res) {
  if (!(await requirePlatformAdminActor(req))) {
    return platformAdminRequired(res);
  }

  if (req.method === 'GET') {
    const { clientId, clientSecret } = await getGscCredentials();
    return res.status(200).json({
      configured: !!(clientId && clientSecret),
      clientIdMasked: clientId ? clientId.slice(0, 12) + '…' + clientId.slice(-6) : null,
      hasSecret: !!clientSecret,
      redirectUri: getRedirectUri(req),
    });
  }

  if (req.method === 'POST') {
    const { clientId, clientSecret } = req.body || {};
    if (!clientId || !clientSecret) {
      return res.status(400).json({ error: 'clientId and clientSecret are required' });
    }
    await saveGscCredentials({ clientId: clientId.trim(), clientSecret: clientSecret.trim() });
    void logAudit({
      req,
      action: 'gsc.oauth_credentials_set',
      targetType: 'platform_integration',
      targetId: 'gsc',
      metadata: {},
    });
    return res.status(200).json({ ok: true });
  }

  if (req.method === 'DELETE') {
    await clearGscCredentials();
    void logAudit({
      req,
      action: 'gsc.oauth_credentials_cleared',
      targetType: 'platform_integration',
      targetId: 'gsc',
      metadata: {},
    });
    return res.status(200).json({ ok: true });
  }

  res.status(405).json({ error: 'Method not allowed' });
});

export const Route = createFileRoute('/api/settings/integrations/gsc/credentials')({
  server: { handlers: allMethods(routeHandler) },
});
