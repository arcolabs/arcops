import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { and, eq, isNull } from 'drizzle-orm';
import { inboxDrafts, inboxThreads } from '@/db/schema';
import { ApiError, sendApiError, withApiErrorBoundary } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

export function createDraftRejectHandler(
  deps: {
    db?: typeof systemDb;
    logAuditFn?: typeof logAudit;
    verifySiteAccess?: (req: any, res: any, siteId: number) => Promise<string | undefined>;
  } = {},
) {
  const db = deps.db ?? systemDb;
  const auditFn = deps.logAuditFn ?? logAudit;
  const verifySite =
    deps.verifySiteAccess ??
    (async (req: any, res: any, siteId: number) => {
      let orgId: string | undefined;
      await withTenant(req, res, async (tdb) => {
        await tdb.assertSiteInOrg(siteId);
        orgId = tdb.orgId;
      });
      return orgId;
    });

  return withApiErrorBoundary(
    async function handler(req: any, res: any) {
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return sendApiError(
          res,
          new ApiError({
            code: 'method_not_allowed',
            httpStatus: 405,
            message: 'Method not allowed. POST is required.',
            detail: { allow: ['POST'] },
          }),
        );
      }

      const siteId = Number(req.query.id);
      const threadId = Number(req.query.threadId);
      const draftId = Number(req.query.draftId);
      if (!Number.isFinite(siteId) || !Number.isFinite(threadId) || !Number.isFinite(draftId)) {
        return sendApiError(
          res,
          new ApiError({
            code: 'invalid_ids',
            httpStatus: 400,
            message: 'Invalid site, thread, or draft id.',
          }),
        );
      }

      const orgId = await verifySite(req, res, siteId);
      if (!orgId) return;

      const [thread] = await db
        .select({ id: inboxThreads.id })
        .from(inboxThreads)
        .where(and(eq(inboxThreads.id, threadId), eq(inboxThreads.siteId, siteId)));
      if (!thread) {
        return sendApiError(
          res,
          new ApiError({
            code: 'thread_not_found',
            httpStatus: 404,
            message: 'Inbox thread not found.',
          }),
        );
      }

      const [existing] = await db
        .select({ id: inboxDrafts.id, sentAt: inboxDrafts.sentAt })
        .from(inboxDrafts)
        .where(and(eq(inboxDrafts.id, draftId), eq(inboxDrafts.threadId, threadId)));
      if (!existing) {
        return sendApiError(
          res,
          new ApiError({ code: 'draft_not_found', httpStatus: 404, message: 'Draft not found.' }),
        );
      }
      if (existing.sentAt) {
        return sendApiError(
          res,
          new ApiError({
            code: 'draft_already_sent',
            httpStatus: 409,
            message: 'Draft was already sent and cannot be rejected.',
          }),
        );
      }

      const now = new Date();
      const bodyJson = (req.body ?? {}) as Record<string, unknown>;
      const reason =
        typeof bodyJson.reason === 'string' ? bodyJson.reason.trim().slice(0, 500) : null;

      const [updated] = await db
        .update(inboxDrafts)
        .set({
          approvalStatus: 'rejected',
          approvedByEmail: req.user.email,
          approvedAt: now,
        })
        .where(
          and(
            eq(inboxDrafts.id, draftId),
            eq(inboxDrafts.threadId, threadId),
            isNull(inboxDrafts.sentAt),
          ),
        )
        .returning();

      if (!updated) {
        return sendApiError(
          res,
          new ApiError({
            code: 'draft_already_sent',
            httpStatus: 409,
            message: 'Draft was already sent and cannot be rejected.',
          }),
        );
      }

      await auditFn({
        user: req.user,
        req,
        siteId,
        action: 'inbox.draft.reject',
        targetType: 'inbox_draft',
        targetId: draftId,
        metadata: { threadId, reason },
      });

      return res.status(200).json({ ok: true, draft: updated });
    },
    {
      fallbackCode: 'internal',
      logLabel: 'inbox draft reject',
      logContext: (req) => ({
        site: req.query.id,
        thread: req.query.threadId,
        draft: req.query.draftId,
        operator: req.user?.email,
      }),
    },
  );
}

export const handler = createDraftRejectHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { POST: 'write' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute(
  '/api/sites/$id/inbox/threads/$threadId/drafts/$draftId/reject',
)({
  server: { handlers: allMethods(routeHandler) },
});
