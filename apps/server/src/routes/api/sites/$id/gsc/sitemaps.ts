import { createFileRoute } from '@tanstack/react-router';

import { getGscSitemapHealth } from '@/lib/gsc';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return res.status(405).json({ error: 'Method not allowed' });
    }
    const siteId = Number(req.query.id);
    if (!Number.isInteger(siteId) || siteId <= 0)
      return res.status(400).json({ error: 'Invalid site id' });
    if (!(await siteInRequestOrg(req, siteId))) {
      return res.status(404).json({ error: 'Site not found' });
    }

    try {
      const health = await getGscSitemapHealth(siteId);
      return res.status(200).json({ status: 'ok', ...health });
    } catch {
      return res.status(200).json({
        status: 'unavailable',
        rows: [],
        totals: {
          sitemaps: 0,
          pending: 0,
          errors: 0,
          warnings: 0,
          submittedUrls: 0,
          indexedUrls: 0,
        },
        checkedAt: new Date().toISOString(),
      });
    }
  },
  { requiredScope: { GET: 'read' } },
);

export const Route = createFileRoute('/api/sites/$id/gsc/sitemaps')({
  server: { handlers: allMethods(routeHandler) },
});
