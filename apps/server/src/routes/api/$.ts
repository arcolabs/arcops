import { createFileRoute } from '@tanstack/react-router';

// Catch-all for /api paths no route matches. Without it the request falls
// through to the SSR page handler, which answers a JSON client with a
// misleading 500 ("Only HTML requests are supported here"), so a removed
// endpoint looked like a server crash to the CLI and MCP callers. Every more
// specific /api route (including the /api/auth/$ splat) still wins.
function notFound({ request }: { request: Request }): Promise<Response> {
  const path = new URL(request.url).pathname;
  return Promise.resolve(
    Response.json(
      {
        error: {
          code: 'not_found',
          message: `No API route for ${request.method} ${path}.`,
          detail: { path },
        },
      },
      { status: 404 },
    ),
  );
}

export const Route = createFileRoute('/api/$')({
  server: {
    handlers: { GET: notFound, POST: notFound, PUT: notFound, PATCH: notFound, DELETE: notFound },
  },
});
