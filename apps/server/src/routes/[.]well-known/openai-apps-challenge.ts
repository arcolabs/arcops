import { createFileRoute } from '@tanstack/react-router';

/**
 * OpenAI plugin portal domain verification. Returns the raw token with no JSON
 * and no trailing newline. Updatable without a redeploy via:
 *   OPENAI_APPS_CHALLENGE=<token> bun run apps/server/scripts/set-openai-challenge.ts
 */
const handle = async ({ request }: { request: Request }) =>
  (await import('@/lib/mcp-oauth/challenge')).handleOpenAiAppsChallengeRequest({
    method: request.method,
  });

export const Route = createFileRoute('/.well-known/openai-apps-challenge')({
  server: { handlers: { GET: handle, HEAD: handle } },
});
