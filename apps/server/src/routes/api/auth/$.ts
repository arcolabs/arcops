import { createFileRoute } from '@tanstack/react-router';
import { auth } from '@/lib/auth';

// Native Better Auth HTTP endpoints that bypass Arcops authorization or allow
// direct metadata/deletion tampering:
// - /api/auth/api-key/* -> use /api/auth/api-keys and /api/auth/api-keys/$id
// - /api/auth/organization/update -> allows arbitrary organization.metadata
//   writes (which hold server-owned _arcops_billing state); use /api/auth/workspace
// - /api/auth/organization/delete -> bypasses subscription/site cleanup safeguards
function guardNativeBetterAuthPath(request: Request): Response | null {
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
  if (/^\/api\/auth\/organization\/(update|delete)(\/|$)/i.test(pathname)) {
    return Response.json(
      { error: 'Not found. Manage workspace settings via /api/auth/workspace.' },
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
      GET: async ({ request }) => guardNativeBetterAuthPath(request) ?? auth.handler(request),
      POST: async ({ request }) => guardNativeBetterAuthPath(request) ?? auth.handler(request),
    },
  },
});
