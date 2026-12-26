import { describe, expect, test } from 'bun:test';
import { Route } from './$';

// An /api path with no route used to fall through to the SSR page handler,
// which answers a JSON-accepting client (the CLI) with
// 500 {"error":"Only HTML requests are supported here"}. Removed endpoints
// (e.g. the growth ledger, #435) looked like a server crash instead of a
// missing route.
describe('/api catch-all', () => {
  const handlers = (Route.options as any).server.handlers as Record<
    string,
    (ctx: { request: Request }) => Promise<Response>
  >;

  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    test(`${method} on an unknown /api path is a JSON 404 envelope`, async () => {
      const request = new Request('http://localhost/api/sites/1/growth/outcomes', {
        method,
        headers: { accept: 'application/json' },
      });
      const res = await handlers[method]!({ request });
      expect(res.status).toBe(404);
      expect(res.headers.get('content-type')).toContain('application/json');
      const body = await res.json();
      expect(body.error.code).toBe('not_found');
      expect(body.error.detail.path).toBe('/api/sites/1/growth/outcomes');
    });
  }
});
