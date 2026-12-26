import { createFileRoute } from '@tanstack/react-router';

import { jsonError } from '@/lib/api-error';
import { withTenant } from '@/lib/db/tenant';
import { readPlatformBillingView } from '@/lib/platform-billing/service';
import { allMethods } from '@/server/next-shim';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

async function platformBillingHandler(req: any, res: any) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return jsonError(res, {
      code: 'method_not_allowed',
      message: 'Method not allowed.',
      httpStatus: 405,
    });
  }
  const siteId = Number(req.query.id);
  if (!Number.isInteger(siteId) || siteId <= 0) {
    return jsonError(res, { code: 'site_not_found', message: 'Site not found.', httpStatus: 404 });
  }
  return withTenant(req, res, async (tdb) => {
    await tdb.assertSiteInOrg(siteId);
    return res.status(200).json(await readPlatformBillingView(tdb.orgId, siteId));
  });
}

export const Route = createFileRoute('/api/sites/$id/billing')({
  server: { handlers: allMethods(withAuthOrToken(platformBillingHandler)) },
});
