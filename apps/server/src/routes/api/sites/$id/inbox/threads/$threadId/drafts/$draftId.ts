import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { db } from '@/lib/db';
import { sites, inboxThreads, inboxDrafts } from '@/db/schema';
import { eq, and, isNull } from 'drizzle-orm';
import { logAudit } from '@/lib/audit';
import {
  methodNotAllowed,
  siteNotFound,
  threadNotFound,
  badRequest,
  jsonError,
} from '@/lib/api-error';

const handler = async function handler(req: any, res: any) {
  const siteId = Number(req.query.id);
  const threadId = Number(req.query.threadId);
  const draftId = Number(req.query.draftId);
  if (!Number.isFinite(siteId) || !Number.isFinite(threadId) || !Number.isFinite(draftId)) {
    return badRequest(res, {
      code: 'invalid_ids',
      message: 'Invalid site, thread, or draft id.',
      detail: { site_id: req.query.id, thread_id: req.query.threadId, draft_id: req.query.draftId },
    });
  }
  const [site] = await db.select({ id: sites.id }).from(sites).where(eq(sites.id, siteId));
  if (!site) return siteNotFound(res, siteId);
  const [thread] = await db
    .select({ id: inboxThreads.id })
    .from(inboxThreads)
    .where(and(eq(inboxThreads.id, threadId), eq(inboxThreads.siteId, siteId)));
  if (!thread) return threadNotFound(res, threadId);

  // No sentAt filter on the lookup: a sent draft is still a real draft (kept
  // as provenance for the promoted message). GET returns it with sentAt set so
  // clients can tell sent from missing; DELETE alone refuses sent drafts.
  // Filtering here 404'd the CLI's pre-send preview on retries, masking the
  // send endpoint's idempotency replay (second production-e2e bug).
  const [draft] = await db
    .select()
    .from(inboxDrafts)
    .where(and(eq(inboxDrafts.id, draftId), eq(inboxDrafts.threadId, threadId)));
  if (!draft)
    return jsonError(res, {
      code: 'draft_not_found',
      message: 'Draft not found on this thread.',
      httpStatus: 404,
      detail: { draft_id: draftId, thread_id: threadId },
    });

  if (req.method === 'GET') {
    return res.status(200).json({ draft });
  }
  if (req.method === 'DELETE') {
    // Atomic guard: the deletion itself carries the sent_at IS NULL condition,
    // so a draft-send committing between our read and this DELETE can't have
    // its provenance row deleted (the in-memory draft.sentAt check alone was a
    // TOCTOU). Zero rows deleted for an existing draft = it just got sent.
    const [deleted] = await db
      .delete(inboxDrafts)
      .where(and(eq(inboxDrafts.id, draftId), isNull(inboxDrafts.sentAt)))
      .returning({ id: inboxDrafts.id });
    if (!deleted) {
      return jsonError(res, {
        code: 'draft_already_sent',
        message: 'Sent drafts cannot be deleted (kept as send provenance).',
        httpStatus: 409,
        detail: { draft_id: draftId },
      });
    }
    await logAudit({
      user: req.user,
      req,
      siteId,
      action: 'inbox.draft.delete',
      targetType: 'inbox_draft',
      targetId: draftId,
      metadata: { threadId },
    });
    return res.status(204).end();
  }

  return methodNotAllowed(res, ['GET', 'DELETE']);
};

const routeHandler = withAuthOrToken(handler, {
  requiredScope: { DELETE: 'write' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/inbox/threads/$threadId/drafts/$draftId')({
  server: { handlers: allMethods(routeHandler) },
});
