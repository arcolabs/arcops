import { createFileRoute } from '@tanstack/react-router';

import { defineSiteRoute } from '@/lib/site-route';
import { allMethods } from '@/server/next-shim';

// Internal observation for the approval telemetry (autonomy step 1). Org-admin
// read of per-surface approval latency, abandonment, and no-edit approval
// rate; the E-tier unlock parameters get set from these numbers.
const routeHandler = defineSiteRoute({
  GET: {
    scope: 'read',
    admin: true,
    handler: async ({ req, res, siteId, tdb }) => {
      const abandonParam = Number(req.query?.abandon_days);
      const metrics = await tdb.approvalMetrics(
        siteId,
        Number.isFinite(abandonParam) && abandonParam > 0 ? abandonParam : 7,
      );
      return res.status(200).json({ site_id: siteId, surfaces: metrics });
    },
  },
});

export const Route = createFileRoute('/api/sites/$id/approval-metrics')({
  server: { handlers: allMethods(routeHandler) },
});
