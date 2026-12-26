import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { withTenant } from '@/lib/db/tenant';
import { markThreadSpam } from '@/lib/inbox';
import { methodNotAllowed, threadNotFound } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';

// Mirrors close.ts, except the site check goes through TenantDB (raw db is
// tenant-guard restricted for new routes). Undo path: POST .../open.
const handler = async function handler(req: any, res: any) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  const { id, threadId } = req.query;

  return withTenant(req, res, async (tdb) => {
    await tdb.assertSiteInOrg(Number(id));
    try {
      await markThreadSpam(id as string, threadId as string);
      await logAudit({
        user: req.user,
        req,
        siteId: Number(id),
        action: 'inbox.thread.spam',
        targetType: 'inbox_thread',
        targetId: threadId,
        metadata: null,
      });
      return res.status(200).json({ ok: true });
    } catch (err) {
      if ((err as Error).message === 'thread_not_found') {
        return threadNotFound(res, Number(threadId));
      }
      throw err;
    }
  });
};

const routeHandler = withAuthOrToken(handler, {
  requiredScope: { POST: 'write' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/inbox/threads/$threadId/spam')({
  server: { handlers: allMethods(routeHandler) },
});
