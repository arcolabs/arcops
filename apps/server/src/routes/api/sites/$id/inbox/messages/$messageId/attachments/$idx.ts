import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { and, eq } from 'drizzle-orm';
import { db } from '@/lib/db';
import { getMessageBody } from '@/lib/inbox';
import { getAttachmentStream } from '@/lib/r2';
import { buildContentDisposition } from '@/lib/content-disposition';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { methodNotAllowed, siteNotFound, badRequest, jsonError } from '@/lib/api-error';
import { inboxMessages, sites } from '@/db/schema';
import {
  buildTelegramAttachmentFilename,
  extractTgAttachmentsFromChannelMeta,
  hydrateSingleTelegramAttachmentToR2,
  normalizeTgAttachmentMime,
  resolveTelegramBotTokenForThread,
  SAFE_INLINE_IMAGE_MIME_TYPES,
  sniffRasterImageMime,
  TG_DOWNLOAD_TIMEOUT_MS,
  TG_INBOUND_R2_MAX_BYTES,
  TG_PROXY_MAX_BYTES,
} from '@/lib/telegram/attachments';
import { downloadTelegramFile, TelegramApiError } from '@/lib/telegram/client';

export interface InboxAttachmentHandlerDeps {
  db?: typeof db;
  siteInRequestOrgFn?: typeof siteInRequestOrg;
  getMessageBodyFn?: typeof getMessageBody;
  getAttachmentStreamFn?: typeof getAttachmentStream;
  resolveTelegramBotTokenFn?: typeof resolveTelegramBotTokenForThread;
  downloadTelegramFileFn?: typeof downloadTelegramFile;
  hydrateSingleAttachmentFn?: typeof hydrateSingleTelegramAttachmentToR2;
}

export function createInboxAttachmentHandler(deps: InboxAttachmentHandlerDeps = {}) {
  const dbHandle = deps.db ?? db;
  const checkSiteOrg = deps.siteInRequestOrgFn ?? siteInRequestOrg;
  const readMessageBody = deps.getMessageBodyFn ?? getMessageBody;
  const readR2Stream = deps.getAttachmentStreamFn ?? getAttachmentStream;
  const resolveBotToken = deps.resolveTelegramBotTokenFn ?? resolveTelegramBotTokenForThread;
  const downloadTgFile = deps.downloadTelegramFileFn ?? downloadTelegramFile;
  const lazyHydrate = deps.hydrateSingleAttachmentFn ?? hydrateSingleTelegramAttachmentToR2;

  return async function handler(req: any, res: any) {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);

    const { id, messageId, idx } = req.query;
    const siteId = Number(id);
    const msgId = Number(messageId);
    const attachIdx = Number(idx);

    if (
      !Number.isSafeInteger(siteId) ||
      siteId <= 0 ||
      !Number.isSafeInteger(msgId) ||
      msgId <= 0 ||
      !Number.isSafeInteger(attachIdx) ||
      attachIdx < 0
    ) {
      return badRequest(res, {
        code: 'invalid_params',
        message: 'Invalid site, message, or attachment index.',
        detail: { site_id: id, message_id: messageId, idx },
      });
    }

    if (!(await checkSiteOrg(req, siteId))) {
      return res.status(404).json({ error: 'Site not found' });
    }

    const [site] = await dbHandle.select({ id: sites.id }).from(sites).where(eq(sites.id, siteId));
    if (!site) return siteNotFound(res, siteId);

    const [msg] = await dbHandle
      .select({
        id: inboxMessages.id,
        threadId: inboxMessages.threadId,
        channelMetaJson: inboxMessages.channelMetaJson,
      })
      .from(inboxMessages)
      .where(and(eq(inboxMessages.id, msgId), eq(inboxMessages.siteId, siteId)));
    if (!msg)
      return jsonError(res, {
        code: 'message_not_found',
        message: 'Inbox message not found.',
        httpStatus: 404,
        detail: { message_id: msgId },
      });

    const body = await readMessageBody(msgId);
    const attachment = body.attachments[attachIdx];
    const tgAttachments = extractTgAttachmentsFromChannelMeta(msg.channelMetaJson);
    const tgAtt = tgAttachments[attachIdx];

    if (!attachment && !tgAtt)
      return jsonError(res, {
        code: 'attachment_not_found',
        message: 'Attachment not found at that index.',
        httpStatus: 404,
        detail: { message_id: msgId, idx: attachIdx },
      });

    if (attachment?.storage_key) {
      const filename = attachment.filename ?? `attachment-${attachIdx}`;
      const contentType = attachment.content_type ?? 'application/octet-stream';
      const inline =
        req.query.inline === '1' &&
        attachment.disposition === 'inline' &&
        SAFE_INLINE_IMAGE_MIME_TYPES.has(contentType.toLowerCase());

      res.setHeader('Content-Type', contentType);
      res.setHeader(
        'Content-Disposition',
        buildContentDisposition(inline ? 'inline' : 'attachment', filename),
      );
      if (attachment.size) res.setHeader('Content-Length', attachment.size);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      if (inline) {
        res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
      }

      const logCtx = `site=${siteId} msg=${msgId} idx=${attachIdx} key=${attachment.storage_key}`;
      try {
        const stream = await readR2Stream(attachment.storage_key);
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
      return;
    }

    if (!tgAtt?.fileId)
      return jsonError(res, {
        code: 'attachment_unavailable',
        message: 'Attachment content is unavailable (no storage key).',
        httpStatus: 404,
        detail: { message_id: msgId, idx: attachIdx },
      });

    const botToken = await resolveBotToken(dbHandle, {
      siteId,
      threadId: msg.threadId,
    });
    if (!botToken)
      return jsonError(res, {
        code: 'attachment_unavailable',
        message: 'Telegram bot token is unavailable for this thread.',
        httpStatus: 404,
        detail: { message_id: msgId, idx: attachIdx },
      });

    let downloaded: { bytes: Buffer; filePath: string; fileSize: number | null };
    try {
      downloaded = await downloadTgFile(botToken, tgAtt.fileId, {
        maxBytes: TG_PROXY_MAX_BYTES,
        timeoutMs: TG_DOWNLOAD_TIMEOUT_MS,
      });
    } catch (err) {
      if (err instanceof Error && err.message === 'attachment_too_large') {
        return jsonError(res, {
          code: 'attachment_too_large',
          message: `Attachment exceeds ${TG_PROXY_MAX_BYTES} byte limit.`,
          httpStatus: 413,
          detail: { message_id: msgId, idx: attachIdx },
        });
      }
      if (err instanceof TelegramApiError && err.httpStatus === 404) {
        return jsonError(res, {
          code: 'attachment_unavailable',
          message: 'Telegram attachment not found.',
          httpStatus: 404,
          detail: { message_id: msgId, idx: attachIdx },
        });
      }
      console.error(
        `[inbox attachment] telegram proxy failed site=${siteId} msg=${msgId} idx=${attachIdx}: ${(err as Error).message}`,
      );
      return jsonError(res, {
        code: 'upstream_fetch_failed',
        message: 'Failed to fetch Telegram attachment.',
        httpStatus: 502,
        detail: { message_id: msgId, idx: attachIdx },
      });
    }

    const sniffed = sniffRasterImageMime(downloaded.bytes);
    const inline = req.query.inline === '1' && sniffed !== null;
    const baseMime = normalizeTgAttachmentMime(tgAtt);
    const isDeclaredImage = SAFE_INLINE_IMAGE_MIME_TYPES.has(baseMime) || tgAtt.kind === 'photo';
    const resolvedContentType =
      sniffed ?? (isDeclaredImage ? 'application/octet-stream' : baseMime);
    const filename = buildTelegramAttachmentFilename(tgAtt, attachIdx, downloaded.filePath);

    res.setHeader('Content-Type', resolvedContentType);
    res.setHeader(
      'Content-Disposition',
      buildContentDisposition(inline ? 'inline' : 'attachment', filename),
    );
    res.setHeader('Content-Length', downloaded.bytes.length);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    if (inline) {
      res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
    }

    if (downloaded.bytes.length <= TG_INBOUND_R2_MAX_BYTES) {
      void lazyHydrate({
        db: dbHandle,
        siteId,
        messageId: msgId,
        idx: attachIdx,
        tgAttachments,
        filename,
        contentType: resolvedContentType,
        bytes: downloaded.bytes,
      }).catch((err) => {
        console.error(
          `[inbox attachment] lazy hydrate failed site=${siteId} msg=${msgId} idx=${attachIdx}: ${(err as Error).message}`,
        );
      });
    }

    res.status(200).send(downloaded.bytes);
  };
}

const routeHandler = withAuthOrToken(createInboxAttachmentHandler(), {
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/inbox/messages/$messageId/attachments/$idx')({
  server: { handlers: allMethods(routeHandler) },
});
