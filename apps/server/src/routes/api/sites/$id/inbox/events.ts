import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { methodNotAllowed, siteNotFound } from '@/lib/api-error';
import { subscribe } from '@/lib/inbox-bus';

// SSE stream of inbox events for a single site. One connection per open
// tab × operator. The heartbeat every 25s defeats Cloudflare's 100s idle
// timeout and lets `EventSource.onerror` detect network drops quickly.
//
// Pages Router + Next runs Node handlers as plain http.IncomingMessage /
// ServerResponse, so `res.write()` works. `bodyParser: false` is not
// required for GET — we never read the body.

const routeHandler = withAuth(
  async function handler(req, res) {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    const { id } = req.query;
    const siteId = Number(id);
    if (!(await siteInRequestOrg(req, siteId))) return siteNotFound(res, siteId);

    res.setHeader('Content-Type', 'text/event-stream');
    // `no-transform` is critical — Cloudflare will otherwise try to gzip
    // the stream and break the delimiter-based framing.
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof (res as any).flushHeaders === 'function') {
      (res as any).flushHeaders();
    }

    // Initial hello so the client knows the stream is live and any proxies
    // have flushed the headers.
    res.write(`: connected site=${siteId}\n\n`);

    const unsub = subscribe(siteId, (evt) => {
      res.write(`data: ${JSON.stringify(evt)}\n\n`);
    });

    const heartbeat = setInterval(() => {
      res.write(`:ping\n\n`);
    }, 25_000);

    const cleanup = () => {
      clearInterval(heartbeat);
      unsub();
    };
    req.signal.addEventListener('abort', cleanup, { once: true });
  },
  { requireFeature: 'unified_inbox' },
);

export const Route = createFileRoute('/api/sites/$id/inbox/events')({
  server: { handlers: allMethods(routeHandler) },
});
