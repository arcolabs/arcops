import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

// Promote a saved draft to an outbound reply. Closes the loop the CLI used
// to leave open ("draft saved, review in web"). On success the draft is
// marked sent_at; the actual outbound message lives in inbox_messages via
// sendReply, which already enforces rate limit + thread/site invariants.

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { db as defaultDb } from '@/lib/db';
import { inboxThreads, inboxDrafts } from '@/db/schema';
import { eq, and, isNotNull, isNull, desc, ne, sql } from 'drizzle-orm';
import {
  findAcceptedInboxDeliveryForRequest,
  isInboxAsyncDeliveryEnabled,
  parseMikaDraftBody,
  sendReply,
} from '@/lib/inbox';
import {
  isApiKeyRequest,
  isHumanApprovedDraft,
  isHumanApprovedSentDraft,
} from '@/lib/inbox-decision-policy';
import { withTenant } from '@/lib/db/tenant';
import { ApiError, sendApiError, withApiErrorBoundary } from '@/lib/api-error';
import { runIdempotent, fingerprintIdempotency, readIdempotencyKey } from '@/lib/idempotency';
import { drizzleIdempotencyStore } from '@/lib/idempotency-store';
import { logAudit } from '@/lib/audit';

export function createDraftSendHandler(
  deps: {
    db?: typeof defaultDb;
    logAuditFn?: typeof logAudit;
    sendReplyFn?: typeof sendReply;
    runIdempotentFn?: typeof runIdempotent;
    isAsyncDeliveryEnabledFn?: typeof isInboxAsyncDeliveryEnabled;
    findAcceptedDeliveryFn?: typeof findAcceptedInboxDeliveryForRequest;
    verifySiteAccess?: (req: any, res: any, siteId: number) => Promise<string | undefined>;
  } = {},
) {
  return withApiErrorBoundary(
    async function handler(req: any, res: any) {
      const db = deps.db ?? defaultDb;
      const auditFn = deps.logAuditFn ?? logAudit;
      const replyFn = deps.sendReplyFn ?? sendReply;
      const idempotentFn = deps.runIdempotentFn ?? runIdempotent;
      const asyncDeliveryFn = deps.isAsyncDeliveryEnabledFn ?? isInboxAsyncDeliveryEnabled;
      const findAcceptedDeliveryFn =
        deps.findAcceptedDeliveryFn ?? findAcceptedInboxDeliveryForRequest;
      const verifySite =
        deps.verifySiteAccess ??
        (async (r: any, response: any, targetSiteId: number) => {
          let orgId: string | undefined;
          await withTenant(r, response, async (tdb) => {
            await tdb.assertSiteInOrg(targetSiteId);
            orgId = tdb.orgId;
          });
          return orgId;
        });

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
      if (!thread)
        return sendApiError(
          res,
          new ApiError({
            code: 'thread_not_found',
            httpStatus: 404,
            message: 'Inbox thread not found.',
          }),
        );

      // Load the draft WITHOUT the `sentAt IS NULL` filter. A retry of an
      // already-sent draft must still load the draft (to feed the idempotency
      // fingerprint and to tell "already sent" from "missing") - filtering on
      // sentAt here would 404 the retry BEFORE idempotency can replay it (the
      // production e2e bug: draft send retry returned 404 instead of replaying).
      // bodyText goes into the fingerprint so an edited draft isn't replayed as the
      // original send.
      const [draft] = await db
        .select()
        .from(inboxDrafts)
        .where(and(eq(inboxDrafts.id, draftId), eq(inboxDrafts.threadId, threadId)));
      if (!draft)
        return sendApiError(
          res,
          new ApiError({ code: 'draft_not_found', httpStatus: 404, message: 'Draft not found.' }),
        );
      if (draft.approvalStatus === 'rejected') {
        return sendApiError(
          res,
          new ApiError({
            code: 'draft_rejected',
            httpStatus: 409,
            message: 'This draft was rejected and cannot be sent.',
          }),
        );
      }
      const apiKeyCaller = isApiKeyRequest(req);
      // Allow already-sent human-approved drafts to reach idempotentFn so retries
      // with the original Idempotency-Key replay their cached 200/202 result (and
      // keyless or mismatched-key retries return 409 draft_already_sent).
      if (apiKeyCaller && !isHumanApprovedDraft(draft) && !isHumanApprovedSentDraft(draft)) {
        return sendApiError(
          res,
          new ApiError({
            code: 'draft_approval_required',
            httpStatus: 403,
            message:
              'API keys may only send drafts that have been explicitly approved by a human user.',
          }),
        );
      }

      try {
        const idempotencyKey = readIdempotencyKey(req.headers as Record<string, unknown>);
        const fingerprint = fingerprintIdempotency({
          method: 'POST',
          path: `/api/sites/${siteId}/inbox/threads/${threadId}/drafts/${draftId}/send`,
          payload: { draftId, bodyText: draft.bodyText },
        });
        const result = await idempotentFn(drizzleIdempotencyStore, {
          siteId,
          key: idempotencyKey,
          fingerprint,
          createdByEmail: req.user.email,
          run: async ({ recordId }) => {
            const asyncDelivery = asyncDeliveryFn();
            if (recordId !== undefined) {
              const replay = await findAcceptedDeliveryFn(siteId, recordId);
              if (replay) {
                if (replay.threadId !== threadId) {
                  throw new ApiError({
                    code: 'idempotency_conflict',
                    httpStatus: 409,
                    message: 'Idempotency-Key was reused for a different inbox thread.',
                  });
                }
                return {
                  status: 202,
                  body: { ok: true, messageId: replay.messageId, delivery: replay.delivery },
                };
              }
            }
            // The legacy synchronous path still needs a one-shot claim before the
            // provider call. The durable path passes the draft id into sendReply,
            // which claims sent_at in the SAME transaction as message + delivery;
            // a crash can therefore commit all acceptance rows or none of them.
            if (!asyncDelivery) {
              const apiKeyApprovalGuards = apiKeyCaller
                ? [
                    eq(inboxDrafts.approvalStatus, 'approved'),
                    isNotNull(inboxDrafts.approvedAt),
                    isNotNull(inboxDrafts.approvedByEmail),
                    sql`btrim(${inboxDrafts.approvedByEmail}) <> ''`,
                    sql`lower(btrim(${inboxDrafts.approvedByEmail})) NOT LIKE 'api-key:%'`,
                    sql`lower(btrim(${inboxDrafts.approvedByEmail})) NOT LIKE 'system:%'`,
                  ]
                : [];
              if (typeof db.transaction === 'function') {
                await db.transaction(async (tx) => {
                  await tx.execute(
                    sql`SELECT id FROM inbox_threads WHERE id = ${threadId} FOR UPDATE`,
                  );
                  const [latestUnsent] = await tx
                    .select({ id: inboxDrafts.id })
                    .from(inboxDrafts)
                    .where(
                      and(
                        eq(inboxDrafts.siteId, siteId),
                        eq(inboxDrafts.threadId, threadId),
                        isNull(inboxDrafts.sentAt),
                        ne(inboxDrafts.approvalStatus, 'rejected'),
                      ),
                    )
                    .orderBy(desc(inboxDrafts.createdAt), desc(inboxDrafts.id))
                    .limit(1);
                  if (latestUnsent && latestUnsent.id !== draftId) {
                    throw new ApiError({
                      code: 'draft_superseded',
                      httpStatus: 409,
                      message:
                        'A newer draft exists for this thread. Review and send the latest draft.',
                    });
                  }
                  const [claimed] = await tx
                    .update(inboxDrafts)
                    .set({ sentAt: new Date(), approvalStatus: 'sent' })
                    .where(
                      and(
                        eq(inboxDrafts.id, draftId),
                        isNull(inboxDrafts.sentAt),
                        ne(inboxDrafts.approvalStatus, 'rejected'),
                        ...apiKeyApprovalGuards,
                      ),
                    )
                    .returning({ id: inboxDrafts.id });
                  if (!claimed) {
                    const [existing] = await tx
                      .select({
                        approvalStatus: inboxDrafts.approvalStatus,
                        sentAt: inboxDrafts.sentAt,
                        approvedAt: inboxDrafts.approvedAt,
                        approvedByEmail: inboxDrafts.approvedByEmail,
                      })
                      .from(inboxDrafts)
                      .where(and(eq(inboxDrafts.id, draftId), eq(inboxDrafts.threadId, threadId)))
                      .limit(1);
                    if (existing?.approvalStatus === 'rejected') {
                      throw new ApiError({
                        code: 'draft_rejected',
                        httpStatus: 409,
                        message: 'This draft was rejected and cannot be sent.',
                      });
                    }
                    if (
                      apiKeyCaller &&
                      existing &&
                      existing.sentAt == null &&
                      !isHumanApprovedDraft(existing)
                    ) {
                      throw new ApiError({
                        code: 'draft_approval_required',
                        httpStatus: 403,
                        message:
                          'API keys may only send drafts that have been explicitly approved by a human user.',
                      });
                    }
                    throw new ApiError({
                      code: 'draft_already_sent',
                      httpStatus: 409,
                      message:
                        'Draft was already sent. Retry with the same Idempotency-Key to retrieve the original result.',
                    });
                  }
                });
              } else {
                const [claimed] = await db
                  .update(inboxDrafts)
                  .set({ sentAt: new Date(), approvalStatus: 'sent' })
                  .where(
                    and(
                      eq(inboxDrafts.id, draftId),
                      isNull(inboxDrafts.sentAt),
                      ne(inboxDrafts.approvalStatus, 'rejected'),
                      ...apiKeyApprovalGuards,
                    ),
                  )
                  .returning({ id: inboxDrafts.id });
                if (!claimed) {
                  throw new ApiError({
                    code: 'draft_already_sent',
                    httpStatus: 409,
                    message:
                      'Draft was already sent. Retry with the same Idempotency-Key to retrieve the original result.',
                  });
                }
              }
            }
            const outboundBody = parseMikaDraftBody(draft.bodyText).bodyText;
            let r: Awaited<ReturnType<typeof sendReply>>;
            try {
              r = await replyFn(siteId, threadId, {
                body: outboundBody,
                // KEH-276: pass the stored HTML part through to sendReply, exactly
                // like the reply route does. NULL (legacy drafts / drafts saved
                // without HTML) -> omitted -> sendReply ships text-only, i.e. the
                // pre-KEH-276 behavior for every existing draft (zero regression).
                // The idempotency fingerprint above deliberately stays
                // { draftId, bodyText } - drafts are immutable post-create (no
                // PATCH route), so that pair still pins the payload completely.
                ...(draft.bodyHtml ? { bodyHtml: draft.bodyHtml } : {}),
                operatorEmail: req.user.email,
                deliveryRequestRecordId: recordId,
                ...(asyncDelivery
                  ? {
                      deliveryOrgId: orgId,
                      claimDraftId: draftId,
                      ...(apiKeyCaller ? { requireHumanApproval: true } : {}),
                    }
                  : {}),
              });
            } catch (err) {
              if (!asyncDelivery) {
                await db
                  .update(inboxDrafts)
                  .set({
                    sentAt: null,
                    approvalStatus:
                      draft.approvalStatus === 'sent' ? 'draft' : draft.approvalStatus,
                  })
                  .where(eq(inboxDrafts.id, draftId));
              }
              if ((err as Error).message === 'draft_superseded') {
                throw new ApiError({
                  code: 'draft_superseded',
                  httpStatus: 409,
                  message:
                    'A newer draft exists for this thread. Review and send the latest draft.',
                });
              }
              if ((err as Error).message === 'draft_rejected') {
                throw new ApiError({
                  code: 'draft_rejected',
                  httpStatus: 409,
                  message: 'This draft was rejected and cannot be sent.',
                });
              }
              if ((err as Error).message === 'draft_approval_required') {
                throw new ApiError({
                  code: 'draft_approval_required',
                  httpStatus: 403,
                  message:
                    'API keys may only send drafts that have been explicitly approved by a human user.',
                });
              }
              if ((err as Error).message === 'draft_already_sent') {
                throw new ApiError({
                  code: 'draft_already_sent',
                  httpStatus: 409,
                  message:
                    'Draft was already sent. Retry with the same Idempotency-Key to retrieve the original result.',
                });
              }
              throw err;
            }
            await auditFn({
              user: req.user,
              req,
              siteId,
              action: asyncDelivery ? 'inbox.delivery.accepted' : 'inbox.draft.send',
              targetType: 'inbox_draft',
              targetId: draftId,
              metadata: { threadId, messageId: r.messageId, deliveryUid: r.delivery?.uid ?? null },
            });
            if (asyncDelivery) {
              void import('@/lib/inbox-delivery-runner')
                .then(({ kickInboxDeliveryRunner }) => kickInboxDeliveryRunner())
                .catch((err) => console.error('[Inbox Delivery] kick failed:', err));
            }
            return {
              status: asyncDelivery ? 202 : 200,
              body: {
                ok: true,
                messageId: r.messageId,
                ...(r.delivery ? { delivery: r.delivery } : {}),
              },
            };
          },
        });
        return res.status(result.status).json(result.body);
      } catch (err) {
        // toApiError maps the lib's string-coded errors (incl. cf_send_failed ->
        // 502 with the real CF reason in detail.upstream) to the envelope.
        // Idempotency 409s (idempotency_conflict / idempotency_in_progress /
        // draft_already_sent) and the draft_not_found 404 pass through verbatim.
        if (err instanceof ApiError && err.code === 'idempotency_conflict') {
          await auditFn({
            user: req.user,
            req,
            siteId,
            action: 'inbox.idempotency.conflict',
            targetType: 'inbox_draft',
            targetId: draftId,
            metadata: {
              verb: 'inbox.draft.send',
              key: (err.detail as Record<string, unknown>)?.key,
            },
          });
        }
        return sendApiError(res, err, {
          logLabel: 'inbox draft send',
          logContext: { site: siteId, thread: threadId, draft: draftId, operator: req.user.email },
        });
      }
    },
    {
      fallbackCode: 'internal',
      logLabel: 'inbox draft send',
      logContext: (req) => ({
        site: req.query.id,
        thread: req.query.threadId,
        draft: req.query.draftId,
        operator: req.user?.email,
      }),
    },
  );
}

export const handler = createDraftSendHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { POST: 'send' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/inbox/threads/$threadId/drafts/$draftId/send')(
  {
    server: { handlers: allMethods(routeHandler) },
  },
);
