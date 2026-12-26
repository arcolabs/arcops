import { createFileRoute } from '@tanstack/react-router';

import { operationalHealth } from '@/server/operational-health';

declare const __ARCOPS_BUILD_SHA__: string;

export const Route = createFileRoute('/healthz/operations')({
  server: {
    handlers: {
      GET: async () =>
        Response.json(operationalHealth.snapshot(), {
          status: 200,
          headers: {
            'Cache-Control': 'no-store',
            'X-Arcops-Build': __ARCOPS_BUILD_SHA__,
          },
        }),
    },
  },
});
