import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import formidable from 'formidable';
import fs from 'fs';
import crypto from 'crypto';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { isInboxAsyncDeliveryEnabled, sendNewMessage } from '@/lib/inbox';
import { getSiteInboxDecisionPolicy, isApiKeyRequest } from '@/lib/inbox-decision-policy';
import { MAX_NEW_THREAD_RECIPIENTS } from '@/lib/inbox-new-thread-policy';
import { withTenant } from '@/lib/db/tenant';
import { ApiError, sendApiError, withApiErrorBoundary } from '@/lib/api-error';
import { runIdempotent, fingerprintIdempotency, readIdempotencyKey } from '@/lib/idempotency';
import { drizzleIdempotencyStore } from '@/lib/idempotency-store';
import { logAudit } from '@/lib/audit';
import type { NextApiRequest } from '@/lib/http-types';

// Disable Next's JSON body parser so we can stream multipart uploads through
// formidable. JSON callers (no attachments) are handled by reading the raw
// stream ourselves — see parseJson.
const MAX_ATTACH_BYTES = 20 * 1024 * 1024;
const MAX_ATTACH_COUNT = 10;

type ParsedRequest = {
  to: string[];
  cc: string[];
  subject: string;
  body: string;
  // Optional HTML part (S8b / KEH-141). Sent as multipart/alternative
  // alongside the required plain-text body; absent -> pre-S8b behavior.
  bodyHtml?: string;
  fromLocal?: string;
  attachments: Array<{ filename: string; contentType: string; content: Buffer }>;
};

// Accept an email-list field as either a repeated form field or a single
// comma-joined string (the CLI sends comma-joined to keep flag count down).
function splitEmails(raw: unknown): string[] {
  const parts: string[] = [];
  const push = (v: string) => {
    for (const e of v.split(',')) {
      const t = e.trim();
      if (t) parts.push(t);
    }
  };
  if (Array.isArray(raw))
    for (const v of raw) {
      if (typeof v === 'string') push(v);
    }
  else if (typeof raw === 'string') push(raw);
  return parts;
}

function firstString(raw: unknown): string {
  if (Array.isArray(raw)) return typeof raw[0] === 'string' ? raw[0] : '';
  return typeof raw === 'string' ? raw : '';
}

function parseMultipart(req: NextApiRequest): Promise<ParsedRequest> {
  return new Promise((resolve, reject) => {
    const form = formidable({
      maxFileSize: MAX_ATTACH_BYTES,
      maxTotalFileSize: MAX_ATTACH_BYTES,
    });
    form.parse(req, (err, fields, files) => {
      if (err) return reject(err);
      const rawFiles = files.attachments
        ? Array.isArray(files.attachments)
          ? files.attachments
          : [files.attachments]
        : [];
      const attachments = rawFiles.map((f) => ({
        filename: f.originalFilename ?? f.newFilename ?? 'attachment',
        contentType: f.mimetype ?? 'application/octet-stream',
        content: fs.readFileSync(f.filepath),
      }));
      const fromLocal = firstString(fields.from).trim();
      const bodyHtml = firstString(fields.bodyHtml).trim();
      resolve({
        to: splitEmails(fields.to),
        cc: splitEmails(fields.cc),
        subject: firstString(fields.subject),
        body: firstString(fields.body),
        bodyHtml: bodyHtml || undefined,
        fromLocal: fromLocal || undefined,
        attachments,
      });
    });
  });
}

async function parseJson(req: NextApiRequest): Promise<ParsedRequest> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf-8');
  const json = raw ? JSON.parse(raw) : {};
  const fromLocal =
    typeof json.from === 'string' && json.from.trim() ? json.from.trim() : undefined;
  const bodyHtml =
    typeof json.bodyHtml === 'string' && json.bodyHtml.trim() ? json.bodyHtml : undefined;
  return {
    to: Array.isArray(json.to)
      ? json.to.filter((x: unknown): x is string => typeof x === 'string')
      : [],
    cc: Array.isArray(json.cc)
      ? json.cc.filter((x: unknown): x is string => typeof x === 'string')
      : [],
    subject: typeof json.subject === 'string' ? json.subject : '',
    body: typeof json.body === 'string' ? json.body : '',
    bodyHtml,
    fromLocal,
    attachments: [],
  };
}

export function createInboxSendHandler(
  deps: {
    getDecisionPolicyFn?: typeof getSiteInboxDecisionPolicy;
    sendNewMessageFn?: typeof sendNewMessage;
    logAuditFn?: typeof logAudit;
    runIdempotentFn?: typeof runIdempotent;
    isAsyncDeliveryEnabledFn?: typeof isInboxAsyncDeliveryEnabled;
    verifySiteAccess?: (req: any, res: any, siteId: number) => Promise<string | undefined>;
  } = {},
) {
  return withApiErrorBoundary(
    async function handler(req: any, res: any) {
      const getDecisionPolicy = deps.getDecisionPolicyFn ?? getSiteInboxDecisionPolicy;
      const sendMessageFn = deps.sendNewMessageFn ?? sendNewMessage;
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
      const { id } = req.query;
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
                'Direct API-key outbound sends are disabled for this site. Create a draft via POST /api/sites/:id/inbox/threads/:threadId/drafts for human approval, or ask a workspace admin to enable allowApiKeyDirectSend in the site inbox decision policy.',
            }),
          );
        }
      }

      let parsed: ParsedRequest;
      try {
        const ct = req.headers['content-type'] ?? '';
        parsed = ct.includes('multipart/form-data')
          ? await parseMultipart(req)
          : await parseJson(req);
      } catch (err) {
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

      if (parsed.to.length === 0)
        return sendApiError(
          res,
          new ApiError({
            code: 'no_recipients',
            httpStatus: 400,
            message: 'No recipients specified.',
          }),
        );
      if (parsed.to.length + parsed.cc.length > MAX_NEW_THREAD_RECIPIENTS) {
        return sendApiError(
          res,
          new ApiError({
            code: 'too_many_recipients',
            httpStatus: 400,
            message: `Too many recipients (max ${MAX_NEW_THREAD_RECIPIENTS} across To and Cc).`,
          }),
        );
      }
      if (!parsed.subject.trim())
        return sendApiError(
          res,
          new ApiError({
            code: 'subject_required',
            httpStatus: 400,
            message: 'Subject is required.',
          }),
        );
      if (!parsed.body.trim())
        return sendApiError(
          res,
          new ApiError({
            code: 'body_required',
            httpStatus: 400,
            message: 'Email body is required.',
          }),
        );

      const totalAttachBytes = parsed.attachments.reduce((s, a) => s + a.content.length, 0);
      if (totalAttachBytes > MAX_ATTACH_BYTES) {
        return sendApiError(
          res,
          new ApiError({
            code: 'attachments_too_large',
            httpStatus: 413,
            message: 'Attachments exceed the 20MB cap.',
          }),
        );
      }
      if (parsed.attachments.length > MAX_ATTACH_COUNT) {
        return sendApiError(
          res,
          new ApiError({
            code: 'too_many_attachments',
            httpStatus: 413,
            message: 'Too many attachments (max 10).',
          }),
        );
      }

      try {
        // Idempotency (C1/KEH-116): if the client sent an Idempotency-Key, reserve
        // a slot before the side effect so a retry replays the first result instead
        // of sending a second email. Fingerprint from the parsed payload (not raw
        // body - multipart boundary is randomized per request). No key => pass-through.
        const idempotencyKey = readIdempotencyKey(req.headers as Record<string, unknown>);
        const fingerprint = fingerprintIdempotency({
          method: 'POST',
          path: `/api/sites/${id}/inbox/send`,
          payload: {
            to: parsed.to,
            cc: parsed.cc,
            subject: parsed.subject,
            body: parsed.body,
            bodyHtml: parsed.bodyHtml,
            from: parsed.fromLocal,
          },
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
            const r = await sendMessageFn(id as string, {
              to: parsed.to,
              cc: parsed.cc,
              subject: parsed.subject,
              body: parsed.body,
              bodyHtml: parsed.bodyHtml,
              fromLocal: parsed.fromLocal,
              operatorEmail: req.user.email,
              attachments: parsed.attachments.length > 0 ? parsed.attachments : undefined,
              deliveryRequestRecordId: recordId,
              ...(asyncDelivery ? { deliveryOrgId: orgId } : {}),
            });
            // §8.3.2 ③: audit the actual outbound send so `arcops audit ls
            // <site>` surfaces what each agent/key sent. Auditing lives INSIDE
            // the run callback so an idempotency replay (which skips run, and
            // therefore skips sendNewMessage) does NOT emit a duplicate audit
            // row for a send that was never re-sent. Mirrors the sibling
            // draft-send route's placement.
            await auditFn({
              user: req.user,
              req,
              siteId,
              action: r.delivery ? 'inbox.delivery.accepted' : 'inbox.send',
              targetType: 'inbox_thread',
              targetId: r.threadId ?? r.messageId ?? null,
              metadata: {
                subject: parsed.subject,
                recipients: parsed.to,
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
        // Idempotency 409s (idempotency_conflict / idempotency_in_progress) are
        // ApiError instances and pass through verbatim.
        if (err instanceof ApiError && err.code === 'idempotency_conflict') {
          await auditFn({
            user: req.user,
            req,
            siteId,
            action: 'inbox.idempotency.conflict',
            targetType: 'site',
            targetId: siteId,
            metadata: { verb: 'inbox.send', key: (err.detail as Record<string, unknown>)?.key },
          });
        }
        return sendApiError(res, err, {
          logLabel: 'inbox send',
          logContext: { site: id, operator: req.user.email },
        });
      }
    },
    {
      fallbackCode: 'internal',
      logLabel: 'inbox send',
      logContext: (req) => ({ site: req.query.id, operator: req.user?.email }),
    },
  );
}

export const handler = createInboxSendHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { POST: 'send' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/inbox/send')({
  server: { handlers: allMethods(routeHandler, { maxBodyBytes: 26214400 }) },
});
