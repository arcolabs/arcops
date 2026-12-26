import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { revokeToken } from '@/lib/api-tokens';
import { logAudit } from '@/lib/audit';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'DELETE') {
    res.setHeader('Allow', 'DELETE');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const tokenId = Number(req.query.id);
  if (!Number.isFinite(tokenId)) return res.status(400).json({ error: 'Invalid token id' });
  const ok = await revokeToken(req.user.userId, tokenId);
  if (!ok) return res.status(404).json({ error: 'Token not found or already revoked' });
  await logAudit({
    user: req.user,
    req,
    action: 'api_token.revoke',
    targetType: 'api_token',
    targetId: tokenId,
    metadata: null,
  });
  return res.status(204).end();
});

export const Route = createFileRoute('/api/auth/tokens/$id')({
  server: { handlers: allMethods(routeHandler) },
});
