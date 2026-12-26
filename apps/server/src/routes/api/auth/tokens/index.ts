import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { listTokensForUser } from '@/lib/api-tokens';

// S7 (§4 "对外只发新制"): ts_ token ISSUANCE is retired - POST returns 410 and
// points callers at the new Better Auth api-key route. Existing ts_ tokens stay
// readable (GET) and revocable (DELETE /api/auth/tokens/:id) for the retirement
// window; the dual-read in withAuthOrToken keeps accepting them until the
// orchestrator revokes the last one and M8 drops the path.
const routeHandler = withAuth(async function handler(req, res) {
  if (req.method === 'GET') {
    const tokens = await listTokensForUser(req.user.userId);
    return res.status(200).json({ tokens });
  }
  if (req.method === 'POST') {
    res.setHeader('Allow', 'GET');
    return res.status(410).json({
      error:
        'ts_ token issuance is retired. Issue a Better Auth api-key via POST /api/auth/api-keys instead.',
    });
  }
  res.setHeader('Allow', 'GET');
  return res.status(405).json({ error: 'Method not allowed' });
});

export const Route = createFileRoute('/api/auth/tokens/')({
  server: { handlers: allMethods(routeHandler) },
});
