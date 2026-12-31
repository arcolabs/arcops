import { Readable } from 'node:stream';
import { createFileRoute } from '@tanstack/react-router';
import { ApiError } from '@/lib/api-error';
import { buildContentDisposition } from '@/lib/content-disposition';
import { getAttachmentStream } from '@/lib/r2';
import { WIDGET_INLINE_IMAGE_TYPES } from '@/lib/widget/attachments';
import { widgetErrorResponse, withWidgetSession } from '@/lib/widget/auth';
import { getCustomerWidgetAttachment, getWidgetBySiteId } from '@/lib/widget/service';

function parsePositiveId(raw: string, code: string): number {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new ApiError({ code, httpStatus: 404, message: 'Not found.' });
  }
  return n;
}

function parseNonNegativeIdx(raw: string): number {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new ApiError({
      code: 'attachment_not_found',
      httpStatus: 404,
      message: 'Attachment not found.',
    });
  }
  return n;
}

export async function buildWidgetAttachmentResponse(
  request: Request,
  att: { storageKey: string; filename: string; contentType: string; size: number },
  getStreamFn: typeof getAttachmentStream = getAttachmentStream,
): Promise<Response> {
  const url = new URL(request.url);
  const contentType = att.contentType.toLowerCase();
  const inline =
    url.searchParams.get('inline') === '1' && WIDGET_INLINE_IMAGE_TYPES.has(contentType);

  const nodeStream = await getStreamFn(att.storageKey);
  const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;

  const headers = new Headers({
    'Content-Type': att.contentType,
    'Content-Disposition': buildContentDisposition(inline ? 'inline' : 'attachment', att.filename),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "sandbox; default-src 'none'",
    'Cache-Control': 'private, max-age=300',
  });
  if (att.size > 0) {
    headers.set('Content-Length', String(att.size));
  }

  return new Response(webStream, { status: 200, headers });
}

export const Route = createFileRoute(
  '/api/widget/threads/$threadId/messages/$messageId/attachments/$idx',
)({
  server: {
    handlers: {
      GET: ({ request, params }) =>
        withWidgetSession(request, getWidgetBySiteId, async (ctx) => {
          try {
            const threadId = parsePositiveId(params.threadId, 'thread_not_found');
            const messageId = parsePositiveId(params.messageId, 'attachment_not_found');
            const idx = parseNonNegativeIdx(params.idx);

            const att = await getCustomerWidgetAttachment({
              siteId: ctx.siteId,
              externalUserId: ctx.externalUserId,
              threadId,
              messageId,
              idx,
            });
            return await buildWidgetAttachmentResponse(request, att);
          } catch (err) {
            return widgetErrorResponse(err);
          }
        }),
    },
  },
});
