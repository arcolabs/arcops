import { createFileRoute } from '@tanstack/react-router';

declare const __ARCOPS_BUILD_SHA__: string;

// Health check used by the Dockerfile HEALTHCHECK and Zeabur's probe. Matches
// the legacy /healthz path so deploy/observability wiring stays unchanged.
export const Route = createFileRoute('/healthz')({
  server: {
    handlers: {
      GET: async () =>
        new Response('ok', {
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Arcops-Build': __ARCOPS_BUILD_SHA__,
          },
        }),
    },
  },
});
