import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { logAudit } from '@/lib/audit';
import { methodNotAllowed, threadNotFound } from '@/lib/api-error';
import { markThreadUnread } from '@/lib/inbox';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

const handler = async function handler(req: any, res: any) {
  if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
  const siteId = Number(req.query.id);
  const threadId = Number(req.query.threadId);
  try {
    await markThreadUnread(siteId, threadId);
    await logAudit({
      user: req.user,
      req,
      siteId,
      action: 'inbox.thread.mark_unread',
      targetType: 'inbox_thread',
      targetId: threadId,
      metadata: null,
    });
    return res.status(200).json({ ok: true });
  } catch (err) {
    if ((err as Error).message === 'thread_not_found') {
      return threadNotFound(res, threadId);
    }
    throw err;
  }
};

const routeHandler = withAuthOrToken(handler, {
  requiredScope: { POST: 'write' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/inbox/threads/$threadId/mark-unread')({
  server: { handlers: allMethods(routeHandler) },
});
