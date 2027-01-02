import { createFileRoute } from '@tanstack/react-router';

import { buildAgentInstallText } from '@/lib/agent-install';
import { resolveRuntimeOrigin } from '@/ui/runtime-origin';

export const Route = createFileRoute('/agent-install.txt')({
  server: {
    handlers: {
      GET: () =>
        new Response(buildAgentInstallText(resolveRuntimeOrigin()), {
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        }),
    },
  },
});
