import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withTenant } from '@/lib/db/tenant';
import { withAuth } from '@/lib/withAuth';

// Portfolio-level inbox summary: total unread + open-thread count across
// all non-archived sites, plus a per-site breakdown for the sidebar
// badge. One aggregate query, not N per-site round-trips.

const routeHandler = withAuth(
  async function handler(req, res) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return res.status(405).json({ error: 'Method not allowed' });
    }

    return withTenant(req, res, async (tdb) => {
      const startedAt = performance.now();
      const perSiteOut = await tdb.inboxSummary();
      const totals = perSiteOut.reduce(
        (acc, row) => ({
          unread: acc.unread + Number(row.unread),
          open_threads: acc.open_threads + Number(row.open_threads),
        }),
        { unread: 0, open_threads: 0 },
      );
      res.setHeader('Server-Timing', `db;dur=${(performance.now() - startedAt).toFixed(1)}`);
      return res.status(200).json({ totals, sites: perSiteOut });
    });
  },
  { requireFeature: 'unified_inbox' },
);

export const Route = createFileRoute('/api/overview/inbox')({
  server: { handlers: allMethods(routeHandler) },
});
