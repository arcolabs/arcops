import { createFileRoute } from '@tanstack/react-router';
import { withWidgetSession } from '@/lib/widget/auth';
import { subscribeWidgetEvents } from '@/lib/widget/bus';
import { getWidgetBySiteId } from '@/lib/widget/service';

const HEARTBEAT_MS = 25_000;
const MAX_TIMEOUT_MS = 2_147_483_647; // Max 32-bit signed int for setTimeout

export interface CreateWidgetSseOptions {
  nowMs?: number;
  heartbeatMs?: number;
}

export function createWidgetEventStreamResponse(
  request: Request,
  ctx: {
    siteId: number;
    externalUserId: string;
    claims: { ver: number; exp: number };
  },
  opts: CreateWidgetSseOptions = {},
): Response {
  const encoder = new TextEncoder();
  const heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
  const nowMs = opts.nowMs ?? Date.now();
  let cleanup = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let cleaned = false;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      let expiryTimer: ReturnType<typeof setTimeout> | null = null;
      let targetExpiryMs = ctx.claims.exp * 1000;

      const sendEvent = (eventName: string, payload: unknown) => {
        try {
          controller.enqueue(
            encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`),
          );
        } catch {
          // Stream already closed.
        }
      };

      const clearExpiryTimer = () => {
        if (expiryTimer) {
          clearTimeout(expiryTimer);
          expiryTimer = null;
        }
      };

      const scheduleExpiry = (expiresAtMs: number) => {
        clearExpiryTimer();
        targetExpiryMs = Math.min(targetExpiryMs, expiresAtMs);
        const msLeft = targetExpiryMs - Date.now();
        if (msLeft <= 0) {
          sendEvent('error', { code: 'widget_session_expired' });
          cleanup();
          return;
        }
        const delay = Math.min(msLeft, MAX_TIMEOUT_MS);
        expiryTimer = setTimeout(() => {
          const nextLeft = targetExpiryMs - Date.now();
          if (nextLeft <= 0) {
            sendEvent('error', { code: 'widget_session_expired' });
            cleanup();
          } else {
            scheduleExpiry(targetExpiryMs);
          }
        }, delay);
      };

      const sub = subscribeWidgetEvents(
        ctx.siteId,
        ctx.externalUserId,
        (evt) => {
          try {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(evt)}\n\n`));
          } catch {
            cleanup();
          }
        },
        {
          secretVersion: ctx.claims.ver,
          expiresAtMs: targetExpiryMs,
          onRevoke: (reason) => {
            sendEvent('error', { code: reason });
            cleanup();
          },
          onExpiryChange: (nextExpiresAtMs) => {
            if (!cleaned) scheduleExpiry(nextExpiresAtMs);
          },
        },
      );

      if (!sub.ok) {
        sendEvent('error', { code: sub.code });
        controller.close();
        return;
      }

      cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        if (heartbeat) clearInterval(heartbeat);
        clearExpiryTimer();
        sub.unsubscribe();
        try {
          controller.close();
        } catch {
          // Stream already closed/errored.
        }
      };

      // Enforce claims.exp disconnect so expired sessions cannot linger on SSE.
      if (targetExpiryMs - nowMs <= 0) {
        sendEvent('error', { code: 'widget_session_expired' });
        cleanup();
        return;
      }

      scheduleExpiry(targetExpiryMs);

      controller.enqueue(encoder.encode(': connected\n\n'));

      heartbeat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(':ping\n\n'));
        } catch {
          cleanup();
        }
      }, heartbeatMs);

      request.signal.addEventListener('abort', cleanup, { once: true });
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}

export const Route = createFileRoute('/api/widget/events')({
  server: {
    handlers: {
      GET: ({ request }) =>
        withWidgetSession(request, getWidgetBySiteId, async (ctx) =>
          createWidgetEventStreamResponse(request, ctx),
        ),
    },
  },
});
