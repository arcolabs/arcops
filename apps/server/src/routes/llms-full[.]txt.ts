import { createFileRoute } from '@tanstack/react-router';

import { buildLlmsFullTxt } from '@/lib/docs';

export const Route = createFileRoute('/llms-full.txt')({
  server: {
    handlers: {
      GET: () =>
        new Response(buildLlmsFullTxt(), {
          status: 200,
          headers: {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
          },
        }),
    },
  },
});
