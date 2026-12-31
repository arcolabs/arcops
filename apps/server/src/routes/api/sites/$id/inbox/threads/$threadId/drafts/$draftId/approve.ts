import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { and, eq, isNull, ne } from 'drizzle-orm';
import { inboxDrafts, inboxThreads, sites } from '@/db/schema';
import { ApiError, sendApiError, withApiErrorBoundary } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { fingerprintIdempotency, readIdempotencyKey, runIdempotent } from '@/lib/idempotency';
import { drizzleIdempotencyStore } from '@/lib/idempotency-store';
import {
  findAcceptedInboxDeliveryForRequest,
  isInboxAsyncDeliveryEnabled,
  parseMikaDraftBody,
  sendReply,
} from '@/lib/inbox';
import {
  checkInboxOutboundSafety,
  htmlToSafetyScanText,
  type InboxChannel,
  type InboxVisibility,
} from '@/lib/inbox-safety';
import { resolveSiteForbiddenTerms } from '@/lib/facts';
import { resolveHumanApproverEmail } from '@/lib/inbox-decision-policy';
import { resolveTelegramThreadSafetyContext } from '@/lib/telegram/safety-context';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

export function createDraftApproveHandler(
  deps: {
    db?: typeof systemDb;
    logAuditFn?: typeof logAudit;
    sendReplyFn?: typeof sendReply;
    runIdempotentFn?: typeof runIdempotent;
    verifySiteAccess?: (req: any, res: any, siteId: number) => Promise<string | undefined>;
  } = {},
) {
  return withApiErrorBoundary(
    async function handler(req: any, res: any) {
      const db = deps.db ?? systemDb;
      const auditFn = deps.logAuditFn ?? logAudit;
      const replyFn = deps.sendReplyFn ?? sendReply;
      const idempotentFn = deps.runIdempotentFn ?? runIdempotent;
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

      const operatorEmail = resolveHumanApproverEmail(req);
      if (!operatorEmail) {
        return sendApiError(
          res,
          new ApiError({
            code: 'human_approval_required',
            httpStatus: 403,
            message:
              'Draft approval requires an authenticated human browser session; API keys cannot approve drafts.',
          }),
        );
      }

      const [site] = await db
        .select({ id: sites.id, domain: sites.domain, orgId: sites.orgId })
        .from(sites)
        .where(eq(sites.id, siteId));
      if (!site) {
        return sendApiError(
          res,
          new ApiError({ code: 'site_not_found', httpStatus: 404, message: 'Site not found.' }),
        );
      }

      const [thread] = await db
        .select({
          id: inboxThreads.id,
          channel: inboxThreads.channel,
          visibility: inboxThreads.visibility,
          tgBotId: inboxThreads.tgBotId,
          tgUsername: inboxThreads.tgUsername,
        })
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

      const [draft] = await db
        .select()
        .from(inboxDrafts)
        .where(and(eq(inboxDrafts.id, draftId), eq(inboxDrafts.threadId, threadId)));
      if (!draft) {
        return sendApiError(
          res,
          new ApiError({ code: 'draft_not_found', httpStatus: 404, message: 'Draft not found.' }),
        );
      }
      if (draft.approvalStatus === 'rejected') {
        return sendApiError(
          res,
          new ApiError({
            code: 'draft_rejected',
            httpStatus: 409,
            message: 'This draft was rejected and cannot be approved.',
          }),
        );
      }

      const bodyJson = (req.body ?? {}) as Record<string, unknown>;
      const sendNow = bodyJson.send !== false;
      const customBodyText =
        typeof bodyJson.body_text === 'string' ? bodyJson.body_text.trim() : '';
      const storedBodyText = parseMikaDraftBody(draft.bodyText).bodyText;
      const effectiveText = customBodyText || storedBodyText;
      const effectiveHtml =
        draft.bodyHtml && (!customBodyText || customBodyText === storedBodyText)
          ? draft.bodyHtml
          : undefined;

      if (!effectiveText) {
        return sendApiError(
          res,
          new ApiError({
            code: 'body_text_required',
            httpStatus: 422,
            message: 'Reply text is required.',
          }),
        );
      }

      const tgSafetyCtx =
        thread.channel === 'telegram'
          ? await resolveTelegramThreadSafetyContext(db, {
              siteId,
              threadId,
              tgBotId: thread.tgBotId ?? null,
              tgUsername: thread.tgUsername ?? null,
            })
          : null;
      const siteForbiddenTerms = await resolveSiteForbiddenTerms(
        db,
        siteId,
        tgSafetyCtx?.forbiddenTerms,
      );

      const safety = checkInboxOutboundSafety({
        body: effectiveText,
        channel: (thread.channel as InboxChannel) ?? 'email',
        visibility: (thread.visibility as InboxVisibility) ?? 'private',
        siteDomain: site.domain,
        tgUsername: thread.tgUsername,
        allowedTgHandles: tgSafetyCtx?.allowedTgHandles,
        forbiddenTerms: siteForbiddenTerms,
      });
      const htmlSafety = effectiveHtml
        ? checkInboxOutboundSafety({
            body: htmlToSafetyScanText(effectiveHtml),
            channel: (thread.channel as InboxChannel) ?? 'email',
            visibility: (thread.visibility as InboxVisibility) ?? 'private',
            siteDomain: site.domain,
            tgUsername: thread.tgUsername,
            allowedTgHandles: tgSafetyCtx?.allowedTgHandles,
            forbiddenTerms: siteForbiddenTerms,
          })
        : null;
      const allSafetyFlags = Array.from(
        new Set([...safety.safetyFlags, ...(htmlSafety?.safetyFlags ?? [])]),
      );
      const allSafetyDetails = [...safety.details, ...(htmlSafety?.details ?? [])];
      if (!safety.ok || (htmlSafety && !htmlSafety.ok)) {
        return sendApiError(
          res,
          new ApiError({
            code: 'outbound_safety_blocked',
            httpStatus: 422,
            message: 'Draft approval blocked by outbound safety checks.',
            detail: { safety_flags: allSafetyFlags, details: allSafetyDetails },
          }),
        );
      }

      const now = new Date();

      if (!sendNow) {
        const [updated] = await db
          .update(inboxDrafts)
          .set({
            approvalStatus: 'approved',
            approvedByEmail: operatorEmail,
            approvedAt: now,
            safetyFlagsJson: safety.safetyFlags,
            ...(customBodyText ? { bodyText: customBodyText, bodyHtml: null } : {}),
          })
          .where(
            and(
              eq(inboxDrafts.id, draftId),
              eq(inboxDrafts.threadId, threadId),
              isNull(inboxDrafts.sentAt),
              ne(inboxDrafts.approvalStatus, 'rejected'),
            ),
          )
          .returning();
        if (!updated) {
          return sendApiError(
            res,
            new ApiError({
              code: 'draft_already_sent',
              httpStatus: 409,
              message: 'Draft was already sent.',
            }),
          );
        }
        await auditFn({
          user: req.user,
          req,
          siteId,
          action: 'inbox.draft.approve',
          targetType: 'inbox_draft',
          targetId: draftId,
          metadata: { threadId, sendNow: false },
        });
        return res.status(200).json({ ok: true, draft: updated });
      }

      const idempotencyKey = readIdempotencyKey(req.headers as Record<string, unknown>);
      const fingerprint = fingerprintIdempotency({
        method: 'POST',
        path: `/api/sites/${siteId}/inbox/threads/${threadId}/drafts/${draftId}/approve`,
        payload: { draftId, effectiveText },
      });

      const result = await idempotentFn(drizzleIdempotencyStore, {
        siteId,
        key: idempotencyKey,
        fingerprint,
        createdByEmail: operatorEmail,
        run: async ({ recordId }) => {
          const asyncDelivery = isInboxAsyncDeliveryEnabled();
          if (recordId !== undefined) {
            const replay = await findAcceptedInboxDeliveryForRequest(siteId, recordId);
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

          if (!asyncDelivery) {
            const [claimed] = await db
              .update(inboxDrafts)
              .set({
                sentAt: now,
                approvalStatus: 'sent',
                approvedByEmail: operatorEmail,
                approvedAt: now,
                safetyFlagsJson: safety.safetyFlags,
              })
              .where(
                and(
                  eq(inboxDrafts.id, draftId),
                  isNull(inboxDrafts.sentAt),
                  ne(inboxDrafts.approvalStatus, 'rejected'),
                ),
              )
              .returning({ id: inboxDrafts.id });
            if (!claimed) {
              const [existing] = await db
                .select({ approvalStatus: inboxDrafts.approvalStatus })
                .from(inboxDrafts)
                .where(and(eq(inboxDrafts.id, draftId), eq(inboxDrafts.threadId, threadId)))
                .limit(1);
              if (existing?.approvalStatus === 'rejected') {
                throw new ApiError({
                  code: 'draft_rejected',
                  httpStatus: 409,
                  message: 'This draft was rejected and cannot be approved.',
                });
              }
              throw new ApiError({
                code: 'draft_already_sent',
                httpStatus: 409,
                message: 'Draft was already sent.',
              });
            }
          }

          let r: Awaited<ReturnType<typeof sendReply>>;
          try {
            r = await replyFn(siteId, threadId, {
              body: effectiveText,
              ...(effectiveHtml ? { bodyHtml: effectiveHtml } : {}),
              operatorEmail,
              deliveryRequestRecordId: recordId,
              ...(asyncDelivery ? { deliveryOrgId: orgId, claimDraftId: draftId } : {}),
            });
          } catch (err) {
            if (!asyncDelivery) {
              await db
                .update(inboxDrafts)
                .set({ sentAt: null, approvalStatus: draft.approvalStatus })
                .where(eq(inboxDrafts.id, draftId));
            }
            if ((err as Error).message === 'draft_superseded') {
              throw new ApiError({
                code: 'draft_superseded',
                httpStatus: 409,
                message: 'A newer draft exists for this thread. Review and send the latest draft.',
              });
            }
            if ((err as Error).message === 'draft_rejected') {
              throw new ApiError({
                code: 'draft_rejected',
                httpStatus: 409,
                message: 'This draft was rejected and cannot be approved.',
              });
            }
            throw err;
          }

          await auditFn({
            user: req.user,
            req,
            siteId,
            action: asyncDelivery ? 'inbox.delivery.accepted' : 'inbox.draft.approve_send',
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
    },
    {
      fallbackCode: 'internal',
      logLabel: 'inbox draft approve',
      logContext: (req) => ({
        site: req.query.id,
        thread: req.query.threadId,
        draft: req.query.draftId,
        operator: req.user?.email,
      }),
    },
  );
}

export const handler = createDraftApproveHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { POST: 'send' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute(
  '/api/sites/$id/inbox/threads/$threadId/drafts/$draftId/approve',
)({
  server: { handlers: allMethods(routeHandler) },
});
