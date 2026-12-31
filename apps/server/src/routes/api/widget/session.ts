import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { ApiError } from '@/lib/api-error';
import { readRequestBodyCapped } from '@/lib/widget/attachments';
import { widgetErrorResponse } from '@/lib/widget/auth';
import { createWidgetSession } from '@/lib/widget/service';

const sessionBodySchema = z
  .object({
    publicKey: z.string().min(1).max(64),
    ts: z.union([z.string().min(1).max(16), z.number().int().positive()]),
    userId: z.string().min(1).max(128),
    email: z.string().max(254).optional().nullable(),
    name: z.string().max(120).optional().nullable(),
    sig: z.string().min(1).max(128),
  })
  .strict();

function clientIpFromRequest(request: Request): string {
  return (
    request.headers.get('cf-connecting-ip') ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

export async function handleWidgetSessionPost(
  request: Request,
  deps: { createSessionFn?: typeof createWidgetSession } = {},
): Promise<Response> {
  try {
    const raw = await readRequestBodyCapped(request, 16 * 1024);
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new ApiError({
        code: 'invalid_json',
        httpStatus: 400,
        message: 'Request body must be valid JSON.',
      });
    }

    const parsed = sessionBodySchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new ApiError({
        code: 'invalid_request',
        httpStatus: 400,
        message: 'Invalid session payload.',
      });
    }

    const createFn = deps.createSessionFn ?? createWidgetSession;
    const result = await createFn({
      identity: {
        publicKey: parsed.data.publicKey,
        ts: parsed.data.ts,
        userId: parsed.data.userId,
        email: parsed.data.email ?? '',
        name: parsed.data.name ?? '',
      },
      signature: parsed.data.sig,
      clientIp: clientIpFromRequest(request),
    });

    // Strictly JSON bearer token only — NO SameSite=None cookie (eliminates CSRF).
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
}

export const Route = createFileRoute('/api/widget/session')({
  server: {
    handlers: {
      POST: ({ request }) => handleWidgetSessionPost(request),
    },
  },
});
