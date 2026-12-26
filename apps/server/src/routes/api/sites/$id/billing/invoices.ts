import { createFileRoute } from '@tanstack/react-router';

import { jsonError } from '@/lib/api-error';
import { withTenant } from '@/lib/db/tenant';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { sendPlatformBillingError } from '@/lib/platform-billing/http';
import { listPlatformBillingInvoices } from '@/lib/platform-billing/service';
import { allMethods } from '@/server/next-shim';
import { withAuth } from '@/lib/withAuth';

async function platformBillingInvoicesHandler(req: any, res: any) {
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
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);

  return withTenant(req, res, async (tdb) => {
    await tdb.assertSiteInOrg(siteId);
    try {
      const invoices = await listPlatformBillingInvoices({ orgId: tdb.orgId, siteId });
      return res.status(200).json({ invoices });
    } catch (error) {
      return sendPlatformBillingError(res, error);
    }
  });
}

export const Route = createFileRoute('/api/sites/$id/billing/invoices')({
  server: { handlers: allMethods(withAuth(platformBillingInvoicesHandler)) },
});
