import { createFileRoute } from '@tanstack/react-router';
import { ApiError } from '@/lib/api-error';
import { widgetErrorResponse, withWidgetSession } from '@/lib/widget/auth';
import { getCustomerWidgetThread, getWidgetBySiteId } from '@/lib/widget/service';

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

export const Route = createFileRoute('/api/widget/threads/$threadId/')({
  server: {
    handlers: {
      GET: ({ request, params }) =>
        withWidgetSession(request, getWidgetBySiteId, async (ctx) => {
          try {
            const threadId = parsePositiveId(params.threadId);
            const thread = await getCustomerWidgetThread({
              siteId: ctx.siteId,
              externalUserId: ctx.externalUserId,
              threadId,
            });
            return Response.json(
              { thread },
              {
                status: 200,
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
