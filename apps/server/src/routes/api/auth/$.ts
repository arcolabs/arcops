import { createFileRoute } from '@tanstack/react-router';
import { auth } from '@/lib/auth';

// Native Better Auth /api/auth/api-key/* HTTP endpoints allow metadata/userId
// manipulation; all Arcops API-key issuance/revocation goes through
// /api/auth/api-keys and /api/auth/api-keys/$id.
function guardNativeApiKeyPath(request: Request): Response | null {
  let pathname = '';
  try {
    pathname = new URL(request.url, 'http://localhost').pathname;
  } catch {
    return null;
  }
  if (/^\/api\/auth\/api-key(\/|$)/i.test(pathname)) {
    return Response.json(
      { error: 'Not found. Manage API keys via /api/auth/api-keys.' },
      { status: 404 },
    );
  }
  return null;
}

// Better Auth fetch-native handler mounted under /api/auth/*.
// All GET/POST traffic (callbacks, sign-in, sign-out, session, etc.) is
// forwarded to Better Auth's handler, which speaks Request -> Response.
export const Route = createFileRoute('/api/auth/$')({
  server: {
    handlers: {
      GET: async ({ request }) => guardNativeApiKeyPath(request) ?? auth.handler(request),
      POST: async ({ request }) => guardNativeApiKeyPath(request) ?? auth.handler(request),
    },
  },
});
