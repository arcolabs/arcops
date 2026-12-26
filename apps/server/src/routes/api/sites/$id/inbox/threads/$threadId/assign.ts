import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { db } from '@/lib/db';
import { assignThread } from '@/lib/inbox';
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

  // null / "" / missing → unassign. Otherwise must look like an email.
  const raw = req.body?.email;
  let email: string | null;
  if (raw === null || raw === undefined || raw === '') {
    email = null;
  } else if (typeof raw === 'string' && raw.includes('@')) {
    email = raw.trim().toLowerCase();
  } else {
    return badRequest(res, {
      code: 'invalid_email',
      message: 'Assignee email is invalid.',
      detail: { thread_id: Number(threadId) },
    });
  }

  try {
    await assignThread(id as string, threadId as string, email);
    await logAudit({
      user: req.user,
      req,
      siteId: Number(id),
      action: 'inbox.thread.assign',
      targetType: 'inbox_thread',
      targetId: threadId,
      metadata: { email },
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

export const Route = createFileRoute('/api/sites/$id/inbox/threads/$threadId/assign')({
  server: { handlers: allMethods(routeHandler) },
});
