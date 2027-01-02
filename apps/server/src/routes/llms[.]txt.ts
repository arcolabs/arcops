import { createFileRoute } from '@tanstack/react-router';

import { buildLlmsTxt } from '@/lib/docs';
import { resolveRuntimeOrigin } from '@/ui/runtime-origin';

export const Route = createFileRoute('/llms.txt')({
  server: {
    handlers: {
      GET: () =>
        new Response(buildLlmsTxt(resolveRuntimeOrigin()), {
          status: 200,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
          },
        }),
    },
  },
});
