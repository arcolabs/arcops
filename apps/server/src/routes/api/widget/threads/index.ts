import { createFileRoute } from '@tanstack/react-router';
import { parseWidgetSubmission } from '@/lib/widget/attachments';
import { widgetErrorResponse, withWidgetSession } from '@/lib/widget/auth';
import {
  createCustomerWidgetThread,
  getWidgetBySiteId,
  listCustomerWidgetThreads,
} from '@/lib/widget/service';

function clientIpFromRequest(request: Request): string {
  return (
    request.headers.get('cf-connecting-ip') ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

export function deriveWidgetThreadSubject(
  subject: string | null | undefined,
  body: string,
): string {
  const explicitSubject = subject?.trim() || '';
  if (explicitSubject) return explicitSubject.slice(0, 200);
  const firstLine = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return 'Support conversation';
  return firstLine.length > 80 ? `${firstLine.slice(0, 77).trimEnd()}...` : firstLine;
}

export const Route = createFileRoute('/api/widget/threads/')({
  server: {
    handlers: {
      GET: ({ request }) =>
        withWidgetSession(request, getWidgetBySiteId, async (ctx) => {
          try {
            const url = new URL(request.url);
            const rawLimit = url.searchParams.get('limit');
            const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : 20;
            const limit = Number.isFinite(parsedLimit) ? parsedLimit : 20;
            const cursor = url.searchParams.get('cursor')?.trim() || undefined;

            const result = await listCustomerWidgetThreads({
              siteId: ctx.siteId,
              externalUserId: ctx.externalUserId,
              limit,
              cursor,
            });
            return Response.json(result, {
              status: 200,
              headers: {
                'Cache-Control': 'private, no-store',
                'X-Content-Type-Options': 'nosniff',
              },
            });
          } catch (err) {
            return widgetErrorResponse(err);
          }
        }),

      POST: ({ request }) =>
        withWidgetSession(request, getWidgetBySiteId, async (ctx) => {
          try {
            const submission = await parseWidgetSubmission(request, {
              maxFileBytes: ctx.widget.maxAttachmentBytes,
              requireSubject: false,
              forbidAttachments: ctx.isGuest,
            });

            const derivedSubject = deriveWidgetThreadSubject(submission.subject, submission.body);

            const thread = await createCustomerWidgetThread({
              siteId: ctx.siteId,
              widgetId: ctx.widget.id,
              publicKey: ctx.publicKey,
              externalUserId: ctx.externalUserId,
              email: ctx.isGuest ? (submission.email ?? null) : ctx.email,
              name: ctx.name,
              subject: derivedSubject,
              body: submission.body,
              pageUrl: submission.pageUrl,
              clientIp: clientIpFromRequest(request),
              isGuest: ctx.isGuest,
              attachments: submission.attachments,
            });

            return Response.json(
              { thread },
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
