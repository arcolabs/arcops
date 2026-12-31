import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import crypto from 'crypto';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { isInboxAsyncDeliveryEnabled, sendReply } from '@/lib/inbox';
import { getSiteInboxDecisionPolicy, isApiKeyRequest } from '@/lib/inbox-decision-policy';
import { withTenant } from '@/lib/db/tenant';
import { ApiError, sendApiError, withApiErrorBoundary } from '@/lib/api-error';
import {
  assertAttachmentLimits,
  firstFormField,
  parseInboxMultipart,
  type ParsedAttachment,
} from '@/lib/inbox-multipart';
import { runIdempotent, fingerprintIdempotency, readIdempotencyKey } from '@/lib/idempotency';
import { drizzleIdempotencyStore } from '@/lib/idempotency-store';
import { logAudit } from '@/lib/audit';
import type { NextApiRequest } from '@/lib/http-types';

type ParsedRequest = {
  body: string;
  // Optional HTML part (S8b / KEH-141): text + html -> multipart/alternative.
  bodyHtml?: string;
  replyAll: boolean;
  attachments: ParsedAttachment[];
};

async function parseMultipart(req: NextApiRequest): Promise<ParsedRequest> {
  const { fields, attachments } = await parseInboxMultipart(req);
  const bodyText = firstFormField(fields.body);
  const bodyHtmlRaw = firstFormField(fields.bodyHtml);
  const replyAllRaw = firstFormField(fields.replyAll);
  return {
    body: bodyText,
    bodyHtml: bodyHtmlRaw.trim() ? bodyHtmlRaw : undefined,
    replyAll: replyAllRaw === 'true',
    attachments,
  };
}

async function parseJson(req: NextApiRequest): Promise<ParsedRequest> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf-8');
  const json = JSON.parse(raw);
  return {
    body: typeof json.body === 'string' ? json.body : '',
    bodyHtml: typeof json.bodyHtml === 'string' && json.bodyHtml.trim() ? json.bodyHtml : undefined,
    replyAll: json.replyAll === true,
    attachments: [],
  };
}

export function createInboxReplyHandler(
  deps: {
    getDecisionPolicyFn?: typeof getSiteInboxDecisionPolicy;
    sendReplyFn?: typeof sendReply;
    logAuditFn?: typeof logAudit;
    runIdempotentFn?: typeof runIdempotent;
    isAsyncDeliveryEnabledFn?: typeof isInboxAsyncDeliveryEnabled;
    verifySiteAccess?: (req: any, res: any, siteId: number) => Promise<string | undefined>;
  } = {},
) {
  return withApiErrorBoundary(
    async function handler(req: any, res: any) {
      const getDecisionPolicy = deps.getDecisionPolicyFn ?? getSiteInboxDecisionPolicy;
      const replyFn = deps.sendReplyFn ?? sendReply;
      const auditFn = deps.logAuditFn ?? logAudit;
      const idempotentFn = deps.runIdempotentFn ?? runIdempotent;
      const asyncDeliveryFn = deps.isAsyncDeliveryEnabledFn ?? isInboxAsyncDeliveryEnabled;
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
      const { id, threadId } = req.query;
      const siteId = Number(id);
      const orgId = await verifySite(req, res, siteId);
      if (!orgId) return;

      if (isApiKeyRequest(req)) {
        const decisionPolicy = await getDecisionPolicy(siteId);
        if (!decisionPolicy.allowApiKeyDirectSend) {
          return sendApiError(
            res,
            new ApiError({
              code: 'human_approval_required',
              httpStatus: 403,
              message:
                'Direct API-key replies are disabled for this site. Create a draft via POST /api/sites/:id/inbox/threads/:threadId/drafts for human approval, or ask a workspace admin to enable allowApiKeyDirectSend in the site inbox decision policy.',
            }),
          );
        }
      }

      let parsed: ParsedRequest;
      try {
        const ct = String(req.headers['content-type'] ?? '');
        parsed = ct.includes('multipart/form-data')
          ? await parseMultipart(req)
          : await parseJson(req);
      } catch (err) {
        if (err instanceof ApiError) return sendApiError(res, err);
        return sendApiError(
          res,
          new ApiError({
            code: 'parse_failed',
            httpStatus: 400,
            message: 'Could not parse request body.',
            detail: { error: (err as Error).message },
          }),
        );
      }

      if (!parsed.body.trim())
        return sendApiError(
          res,
          new ApiError({
            code: 'body_required',
            httpStatus: 400,
            message: 'Email body is required.',
          }),
        );

      try {
        assertAttachmentLimits(parsed.attachments);
      } catch (err) {
        return sendApiError(res, err);
      }

      try {
        // Idempotency (C1/KEH-116): reserve before the side effect so a retry
        // replays the first result instead of sending a second reply. Fingerprint
        // from the parsed payload (multipart boundary is randomized per request).
        // No key => pass-through.
        const idempotencyKey = readIdempotencyKey(req.headers as Record<string, unknown>);
        const fingerprint = fingerprintIdempotency({
          method: 'POST',
          path: `/api/sites/${id}/inbox/threads/${threadId}/reply`,
          payload: { body: parsed.body, bodyHtml: parsed.bodyHtml, replyAll: parsed.replyAll },
          attachments: parsed.attachments.map((a) => ({
            filename: a.filename,
            contentType: a.contentType,
            sha256: crypto.createHash('sha256').update(a.content).digest('hex'),
          })),
        });
        const result = await idempotentFn(drizzleIdempotencyStore, {
          siteId,
          key: idempotencyKey,
          fingerprint,
          createdByEmail: req.user.email,
          run: async ({ recordId }) => {
            const asyncDelivery = asyncDeliveryFn();
            const r = await replyFn(id as string, threadId as string, {
              body: parsed.body,
              bodyHtml: parsed.bodyHtml,
              replyAll: parsed.replyAll,
              operatorEmail: req.user.email,
              attachments: parsed.attachments.length > 0 ? parsed.attachments : undefined,
              deliveryRequestRecordId: recordId,
              ...(asyncDelivery ? { deliveryOrgId: orgId } : {}),
            });
            // §8.3.2 ③: audit the actual outbound reply so `arcops audit ls
            // <site>` surfaces what each agent/key replied. Auditing lives INSIDE
            // the run callback so an idempotency replay (which skips run, and
            // therefore skips sendReply) does NOT emit a duplicate audit row for
            // a reply that was never re-sent. Mirrors the sibling draft-send
            // route's placement.
            await auditFn({
              user: req.user,
              req,
              siteId,
              action: r.delivery ? 'inbox.delivery.accepted' : 'inbox.reply',
              targetType: 'inbox_thread',
              targetId: Number(threadId),
              metadata: {
                messageId: r.messageId,
                deliveryUid: r.delivery?.uid ?? null,
              },
            });
            if (r.delivery) {
              void import('@/lib/inbox-delivery-runner')
                .then(({ kickInboxDeliveryRunner }) => kickInboxDeliveryRunner())
                .catch((err) => console.error('[Inbox Delivery] kick failed:', err));
            }
            return { status: r.delivery ? 202 : 200, body: r };
          },
        });
        return res.status(result.status).json(result.body);
      } catch (err) {
        // toApiError maps the lib's string-coded errors (incl. cf_send_failed ->
        // 502 with the real CF reason in detail.upstream) to the envelope.
        // Idempotency 409s pass through verbatim.
        if (err instanceof ApiError && err.code === 'idempotency_conflict') {
          await auditFn({
            user: req.user,
            req,
            siteId,
            action: 'inbox.idempotency.conflict',
            targetType: 'inbox_thread',
            targetId: Number(threadId),
            metadata: { verb: 'inbox.reply', key: (err.detail as Record<string, unknown>)?.key },
          });
        }
        return sendApiError(res, err, {
          logLabel: 'inbox reply',
          logContext: { site: id, thread: threadId, operator: req.user.email },
        });
      }
    },
    {
      fallbackCode: 'internal',
      logLabel: 'inbox reply',
      logContext: (req) => ({
        site: req.query.id,
        thread: req.query.threadId,
        operator: req.user?.email,
      }),
    },
  );
}

export const handler = createInboxReplyHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { POST: 'send' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/inbox/threads/$threadId/reply')({
  server: { handlers: allMethods(routeHandler, { maxBodyBytes: 26214400 }) },
});
