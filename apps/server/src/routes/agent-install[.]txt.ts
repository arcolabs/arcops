import { createFileRoute } from '@tanstack/react-router';

import { AGENT_INSTALL_TEXT } from '@/lib/agent-install';

export const Route = createFileRoute('/agent-install.txt')({
  server: {
    handlers: {
      GET: () =>
        new Response(AGENT_INSTALL_TEXT, {
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        }),
    },
  },
});
