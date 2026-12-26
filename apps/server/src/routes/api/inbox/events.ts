import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { methodNotAllowed, siteNotFound } from '@/lib/api-error';
import { withTenant } from '@/lib/db/tenant';
import { subscribe } from '@/lib/inbox-bus';
import { withAuth } from '@/lib/withAuth';

const routeHandler = withAuth(
  async function handler(req, res) {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);

    return withTenant(req, res, async (tdb) => {
      const requestedSiteId =
        typeof req.query.site === 'string' && req.query.site ? Number(req.query.site) : null;
      const sites = await tdb.inboxSummary();
      const siteIds =
        requestedSiteId == null
          ? sites.map((site) => Number(site.id))
          : sites.some((site) => Number(site.id) === requestedSiteId)
            ? [requestedSiteId]
            : [];
      if (requestedSiteId != null && siteIds.length === 0) {
        return siteNotFound(res, requestedSiteId);
      }

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
      res.write(`: connected sites=${siteIds.join(',')}\n\n`);

      const unsubscribers = siteIds.map((siteId) =>
        subscribe(siteId, (event) => {
          res.write(`data: ${JSON.stringify(event)}\n\n`);
        }),
      );
      const heartbeat = setInterval(() => {
        res.write(':ping\n\n');
      }, 25_000);
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        clearInterval(heartbeat);
        unsubscribers.forEach((unsubscribe) => unsubscribe());
      };
      req.signal.addEventListener('abort', cleanup, { once: true });
    });
  },
  { requireFeature: 'unified_inbox' },
);

export const Route = createFileRoute('/api/inbox/events')({
  server: { handlers: allMethods(routeHandler) },
});
