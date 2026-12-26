import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';

import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { withTenant } from '@/lib/db/tenant';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { sendPlatformBillingError } from '@/lib/platform-billing/http';
import { confirmPlatformCheckoutSession } from '@/lib/platform-billing/service';
import { allMethods } from '@/server/next-shim';
import { withAuth } from '@/lib/withAuth';

const confirmInput = z
  .object({
    checkout_session_id: z.string().min(8).max(255),
  })
  .strict();

async function platformCheckoutConfirmHandler(req: any, res: any) {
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
  const parsed = confirmInput.safeParse(req.body);
  if (!parsed.success) {
    return jsonError(res, {
      code: 'invalid_checkout_confirmation',
      message: 'The Checkout confirmation is invalid.',
      httpStatus: 422,
    });
  }
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  return withTenant(req, res, async (tdb) => {
    await tdb.assertSiteInOrg(siteId);
    try {
      const billing = await confirmPlatformCheckoutSession({
        orgId: tdb.orgId,
        siteId,
        checkoutSessionId: parsed.data.checkout_session_id,
      });
      void logAudit({
        user: req.user,
        req,
        siteId,
        action: 'platform_billing.checkout_confirmed',
        targetType: 'site',
        targetId: siteId,
        metadata: { checkout_session_id: parsed.data.checkout_session_id },
      });
      return res.status(200).json(billing);
    } catch (error) {
      return sendPlatformBillingError(res, error);
    }
  });
}

export const Route = createFileRoute('/api/sites/$id/billing/confirm')({
  server: { handlers: allMethods(withAuth(platformCheckoutConfirmHandler)) },
});
