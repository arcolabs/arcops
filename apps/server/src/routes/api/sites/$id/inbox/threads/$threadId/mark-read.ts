import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { db } from '@/lib/db';
import { markThreadRead } from '@/lib/inbox';
import { methodNotAllowed, siteNotFound, threadNotFound } from '@/lib/api-error';
import { eq } from 'drizzle-orm';
import { sites } from '@/db/schema';
import { logAudit } from '@/lib/audit';

const handler = async function handler(req: any, res: any) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  const { id, threadId } = req.query;
  const [site] = await db
    .select({ id: sites.id })
    .from(sites)
    .where(eq(sites.id, Number(id)));
  if (!site) return siteNotFound(res, Number(id));

  try {
    await markThreadRead(id as string, threadId as string);
    await logAudit({
      user: req.user,
      req,
      siteId: Number(id),
      action: 'inbox.thread.mark_read',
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
};

const routeHandler = withAuthOrToken(handler, {
  requiredScope: { POST: 'write' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/inbox/threads/$threadId/mark-read')({
  server: { handlers: allMethods(routeHandler) },
});
