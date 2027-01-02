import { createFileRoute } from '@tanstack/react-router';

import { buildLlmsFullTxt } from '@/lib/docs';
import { resolveRuntimeOrigin } from '@/ui/runtime-origin';

export const Route = createFileRoute('/llms-full.txt')({
  server: {
    handlers: {
      GET: () =>
        new Response(buildLlmsFullTxt(resolveRuntimeOrigin()), {
          status: 200,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
          },
        }),
    },
  },
});
