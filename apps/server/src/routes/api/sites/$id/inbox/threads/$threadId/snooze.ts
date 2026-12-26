import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { db } from '@/lib/db';
import { snoozeThread } from '@/lib/inbox';
import { methodNotAllowed, siteNotFound, threadNotFound, badRequest } from '@/lib/api-error';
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

  const until = typeof req.body?.until === 'string' ? req.body.until : '';
  if (!until)
    return badRequest(res, {
      code: 'until_required',
      message: '`until` is required.',
      detail: { thread_id: Number(threadId) },
    });

  try {
    await snoozeThread(id as string, threadId as string, until);
    await logAudit({
      user: req.user,
      req,
      siteId: Number(id),
      action: 'inbox.thread.snooze',
      targetType: 'inbox_thread',
      targetId: threadId,
      metadata: { until },
    });
    return res.status(200).json({ ok: true });
  } catch (err) {
    const msg = (err as Error).message;
    if (msg === 'thread_not_found') return threadNotFound(res, Number(threadId));
    if (msg === 'invalid_snooze_until' || msg === 'snooze_until_in_past') {
      return badRequest(res, {
        code: msg,
        message: 'Invalid snooze `until` value.',
        detail: { until },
      });
    }
    throw err;
  }
};

const routeHandler = withAuthOrToken(handler, {
  requiredScope: { POST: 'write' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/inbox/threads/$threadId/snooze')({
  server: { handlers: allMethods(routeHandler) },
});
