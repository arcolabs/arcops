import { createFileRoute } from '@tanstack/react-router';

import { withTenant } from '@/lib/db/tenant';
import { getStoredSiteGscIndexHealth } from '@/lib/gsc-index-health';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { isExpectedMissingRelation } from '@/server/cron-errors';
import { allMethods } from '@/server/next-shim';

const routeHandler = withAuthOrToken(
  async function handler(req: any, res: any) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return res.status(405).json({ error: 'Method not allowed' });
    }
    const siteId = Number(req.query.id);
    if (!Number.isInteger(siteId) || siteId <= 0) {
      return res.status(400).json({ error: 'Invalid site id' });
    }

    return withTenant(req, res, async (tdb) => {
      try {
        const data = await getStoredSiteGscIndexHealth(tdb, siteId);
        return res.status(200).json({ status: 'ok', site_id: siteId, ...data });
      } catch (err) {
        if (
          isExpectedMissingRelation(err, 'gsc_index_samples') ||
          isExpectedMissingRelation(err, 'gsc_sitemap_snapshots')
        ) {
          return res.status(200).json({
            status: 'migration_pending',
            site_id: siteId,
            sampled_date: null,
            sampled_count: 0,
            indexed_count: 0,
            indexed_ratio: null,
            discovered_not_indexed_count: 0,
            discovered_not_indexed_ratio: null,
            crawled_not_indexed_count: 0,
            other_excluded_count: 0,
            coverage_breakdown: [],
            alerts: [],
            sitemap_snapshot_date: null,
            sitemap_snapshots: [],
            samples: [],
          });
        }
        throw err;
      }
    });
  },
  { requiredScope: { GET: 'read' } },
);

export const Route = createFileRoute('/api/sites/$id/gsc/index-health')({
  server: { handlers: allMethods(routeHandler) },
});
