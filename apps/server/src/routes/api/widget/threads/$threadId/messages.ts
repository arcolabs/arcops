import { createFileRoute } from '@tanstack/react-router';
import { ApiError } from '@/lib/api-error';
import { parseWidgetSubmission } from '@/lib/widget/attachments';
import { widgetErrorResponse, withWidgetSession } from '@/lib/widget/auth';
import {
  assertCustomerOwnsWidgetThread,
  getWidgetBySiteId,
  replyCustomerWidgetThread,
} from '@/lib/widget/service';

function parsePositiveId(raw: string): number {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new ApiError({
      code: 'thread_not_found',
      httpStatus: 404,
      message: 'Thread not found.',
    });
  }
  return n;
}

export const Route = createFileRoute('/api/widget/threads/$threadId/messages')({
  server: {
    handlers: {
      POST: ({ request, params }) =>
        withWidgetSession(request, getWidgetBySiteId, async (ctx) => {
          try {
            const threadId = parsePositiveId(params.threadId);
            // Mandatory hardening: verify thread ownership BEFORE reading
            // multipart body or uploading any attachments to R2.
            await assertCustomerOwnsWidgetThread({
              siteId: ctx.siteId,
              externalUserId: ctx.externalUserId,
              threadId,
            });

            const submission = await parseWidgetSubmission(request, {
              maxFileBytes: ctx.widget.maxAttachmentBytes,
              requireSubject: false,
              forbidAttachments: ctx.isGuest,
            });

            const message = await replyCustomerWidgetThread({
              siteId: ctx.siteId,
              widgetId: ctx.widget.id,
              externalUserId: ctx.externalUserId,
              email: ctx.email,
              name: ctx.name,
              threadId,
              body: submission.body,
              pageUrl: submission.pageUrl,
              isGuest: ctx.isGuest,
              attachments: submission.attachments,
            });

            return Response.json(
              { message },
              {
                status: 201,
                headers: {
                  'Cache-Control': 'private, no-store',
                  'X-Content-Type-Options': 'nosniff',
                },
              },
            );
          } catch (err) {
            return widgetErrorResponse(err);
          }
        }),
    },
  },
});
