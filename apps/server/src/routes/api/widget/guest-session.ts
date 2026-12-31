import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';
import { ApiError } from '@/lib/api-error';
import { readRequestBodyCapped } from '@/lib/widget/attachments';
import { widgetErrorResponse } from '@/lib/widget/auth';
import { createWidgetGuestSession, resolveWidgetPublicOrigin } from '@/lib/widget/service';

const guestSessionBodySchema = z
  .object({
    publicKey: z.string().min(1).max(64),
    guestToken: z.string().max(256).optional().nullable(),
  })
  .strict();

function clientIpFromRequest(request: Request): string {
  return (
    request.headers.get('cf-connecting-ip') ||
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    'unknown'
  );
}

function resolveHostOrigins(request: Request): string[] {
  const out: string[] = [];
  try {
    out.push(new URL(request.url).origin);
  } catch {
    // Ignore malformed request URL.
  }
  const configured = resolveWidgetPublicOrigin();
  if (configured && !out.includes(configured)) {
    out.push(configured);
  }
  return out;
}

export async function handleWidgetGuestSessionPost(
  request: Request,
  deps: { createGuestSessionFn?: typeof createWidgetGuestSession } = {},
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

    const parsed = guestSessionBodySchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new ApiError({
        code: 'invalid_request',
        httpStatus: 400,
        message: 'Invalid guest session payload.',
      });
    }

    const createFn = deps.createGuestSessionFn ?? createWidgetGuestSession;
    const result = await createFn({
      publicKey: parsed.data.publicKey,
      guestToken: parsed.data.guestToken ?? null,
      originHeader: request.headers.get('origin'),
      secFetchSite: request.headers.get('sec-fetch-site'),
      refererHeader: request.headers.get('referer'),
      widgetHostOrigins: resolveHostOrigins(request),
      clientIp: clientIpFromRequest(request),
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
}

export const Route = createFileRoute('/api/widget/guest-session')({
  server: {
    handlers: {
      POST: ({ request }) => handleWidgetGuestSessionPost(request),
    },
  },
});
