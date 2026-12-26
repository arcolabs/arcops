import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';

import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { withTenant } from '@/lib/db/tenant';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { sendPlatformBillingError } from '@/lib/platform-billing/http';
import { createPlatformPortalSession } from '@/lib/platform-billing/service';
import { allMethods } from '@/server/next-shim';
import { withAuth } from '@/lib/withAuth';

const emptyInput = z.object({}).strict();

async function platformPortalHandler(req: any, res: any) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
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
  if (!emptyInput.safeParse(req.body).success) {
    return jsonError(res, {
      code: 'invalid_portal_request',
      message: 'The request must be empty.',
      httpStatus: 422,
    });
  }
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  return withTenant(req, res, async (tdb) => {
    await tdb.assertSiteInOrg(siteId);
    try {
      const session = await createPlatformPortalSession({ orgId: tdb.orgId, siteId });
      void logAudit({
        user: req.user,
        req,
        siteId,
        action: 'platform_billing.portal_created',
        targetType: 'site',
        targetId: siteId,
      });
      return res.status(200).json({ portal_url: session.url });
    } catch (error) {
      return sendPlatformBillingError(res, error);
    }
  });
}

export const Route = createFileRoute('/api/sites/$id/billing/portal')({
  server: { handlers: allMethods(withAuth(platformPortalHandler)) },
});
