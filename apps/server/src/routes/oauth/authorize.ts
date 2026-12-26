import { createFileRoute } from '@tanstack/react-router';

const handle = async ({ request }: { request: Request }) =>
  (await import('@/lib/mcp-oauth/server')).handleMcpOAuthRequest(request);

export const Route = createFileRoute('/oauth/authorize')({
  server: { handlers: { GET: handle, POST: handle, OPTIONS: handle } },
});
