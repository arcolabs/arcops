import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { methodNotAllowed, threadNotFound } from '@/lib/api-error';
import { withTenant } from '@/lib/db/tenant';
import { getThread } from '@/lib/inbox';
import { parseRequestedDraftId } from '@/lib/requested-draft';
import { withAuth } from '@/lib/withAuth';

const routeHandler = withAuth(
  async function handler(req, res) {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    const threadId = Number(req.query.threadId);
    if (!Number.isInteger(threadId) || threadId <= 0) {
      return threadNotFound(res, threadId);
    }

    return withTenant(req, res, async (tdb) => {
      const siteId = await tdb.inboxThreadSiteId(threadId);
      if (siteId == null) return threadNotFound(res, threadId);
      const requestedDraftId = parseRequestedDraftId(req.query.draft);
      const detail = await getThread(
        siteId,
        threadId,
        requestedDraftId !== undefined ? { requestedDraftId } : undefined,
      );
      if (!detail) return threadNotFound(res, threadId);
      return res.status(200).json(detail);
    });
  },
  { requireFeature: 'unified_inbox' },
);

export const Route = createFileRoute('/api/inbox/threads/$threadId')({
  server: { handlers: allMethods(routeHandler) },
});
