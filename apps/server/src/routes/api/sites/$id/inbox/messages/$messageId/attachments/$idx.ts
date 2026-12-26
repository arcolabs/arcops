import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { getMessageBody } from '@/lib/inbox';
import { getAttachmentStream } from '@/lib/r2';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { methodNotAllowed, siteNotFound, badRequest, jsonError } from '@/lib/api-error';
import { inboxMessages, sites } from '@/db/schema';

const SAFE_INLINE_IMAGE_TYPES = new Set(['image/gif', 'image/jpeg', 'image/png', 'image/webp']);

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);

    const { id, messageId, idx } = req.query;
    const siteId = Number(id);
    const msgId = Number(messageId);
    const attachIdx = Number(idx);

    if (Number.isNaN(siteId) || Number.isNaN(msgId) || Number.isNaN(attachIdx)) {
      return badRequest(res, {
        code: 'invalid_params',
        message: 'Invalid site, message, or attachment index.',
        detail: { site_id: id, message_id: messageId, idx },
      });
    }

    if (!(await siteInRequestOrg(req, siteId))) {
      return res.status(404).json({ error: 'Site not found' });
    }

    const [site] = await db.select({ id: sites.id }).from(sites).where(eq(sites.id, siteId));
    if (!site) return siteNotFound(res, siteId);

    const [msg] = await db
      .select({ id: inboxMessages.id })
      .from(inboxMessages)
      .where(and(eq(inboxMessages.id, msgId), eq(inboxMessages.siteId, siteId)));
    if (!msg)
      return jsonError(res, {
        code: 'message_not_found',
        message: 'Inbox message not found.',
        httpStatus: 404,
        detail: { message_id: msgId },
      });

    const body = await getMessageBody(msgId);
    const attachment = body.attachments[attachIdx];
    if (!attachment)
      return jsonError(res, {
        code: 'attachment_not_found',
        message: 'Attachment not found at that index.',
        httpStatus: 404,
        detail: { message_id: msgId, idx: attachIdx },
      });
    if (!attachment.storage_key)
      return jsonError(res, {
        code: 'attachment_unavailable',
        message: 'Attachment content is unavailable (no storage key).',
        httpStatus: 404,
        detail: { message_id: msgId, idx: attachIdx },
      });

    const filename = attachment.filename ?? `attachment-${attachIdx}`;
    const contentType = attachment.content_type ?? 'application/octet-stream';
    const inline =
      req.query.inline === '1' &&
      attachment.disposition === 'inline' &&
      SAFE_INLINE_IMAGE_TYPES.has(contentType.toLowerCase());

    // RFC 6266 / 5987: non-ASCII filenames must use filename*= with percent-encoded UTF-8.
    // Lone UTF-16 surrogates would make encodeURIComponent throw URIError, so replace
    // them with U+FFFD first. filename= fallback is strictly printable ASCII.
    const sanitized = filename.replace(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
      '\uFFFD',
    );
    const asciiFallback = sanitized.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
    const encoded = encodeURIComponent(sanitized).replace(
      /['()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
    );

    res.setHeader('Content-Type', contentType);
    res.setHeader(
      'Content-Disposition',
      `${inline ? 'inline' : 'attachment'}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`,
    );
    if (attachment.size) res.setHeader('Content-Length', attachment.size);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    if (inline) {
      res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    }

    const logCtx = `site=${siteId} msg=${msgId} idx=${attachIdx} key=${attachment.storage_key}`;
    try {
      const stream = await getAttachmentStream(attachment.storage_key);
      stream.pipe(res);
      stream.on('error', (err) => {
        console.error(`[inbox attachment] stream error ${logCtx}:`, err);
        if (!res.headersSent)
          jsonError(res, {
            code: 'stream_failed',
            message: 'Attachment stream failed.',
            httpStatus: 500,
            detail: { key: attachment.storage_key },
          });
        else res.destroy();
      });
    } catch (err) {
      console.error(`[inbox attachment] r2 get failed ${logCtx}:`, err);
      return jsonError(res, {
        code: 'r2_get_failed',
        message: 'Failed to read attachment from storage.',
        httpStatus: 500,
        detail: { key: attachment.storage_key },
      });
    }
  },
  { requireFeature: 'unified_inbox' },
);

export const Route = createFileRoute('/api/sites/$id/inbox/messages/$messageId/attachments/$idx')({
  server: { handlers: allMethods(routeHandler) },
});
