import { createFileRoute } from '@tanstack/react-router';

const handle = async ({ request }: { request: Request }) =>
  (await import('@/lib/mcp-oauth/server')).handleMcpOAuthRequest(request);

export const Route = createFileRoute('/.well-known/oauth-protected-resource/$')({
  server: { handlers: { GET: handle, HEAD: handle, OPTIONS: handle } },
});
