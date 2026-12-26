import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { db } from '@/lib/db';
import { getThread } from '@/lib/inbox';
import { parseRequestedDraftId } from '@/lib/requested-draft';
import { methodNotAllowed, siteNotFound, threadNotFound } from '@/lib/api-error';
import { eq } from 'drizzle-orm';
import { sites } from '@/db/schema';

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    const { id, threadId } = req.query;
    const [site] = await db
      .select({ id: sites.id })
      .from(sites)
      .where(eq(sites.id, Number(id)));
    if (!site) return siteNotFound(res, Number(id));

    const requestedDraftId = parseRequestedDraftId(req.query.draft);
    const data = await getThread(
      id as string,
      threadId as string,
      requestedDraftId !== undefined ? { requestedDraftId } : undefined,
    );
    if (!data) return threadNotFound(res, Number(threadId));
    return res.status(200).json(data);
  },
  { requireFeature: 'unified_inbox' },
);

export const Route = createFileRoute('/api/sites/$id/inbox/threads/$threadId/')({
  server: { handlers: allMethods(routeHandler) },
});
