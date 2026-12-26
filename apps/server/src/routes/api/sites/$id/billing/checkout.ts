import { createFileRoute } from '@tanstack/react-router';
import { z } from 'zod';

import { jsonError } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { withTenant } from '@/lib/db/tenant';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { sendPlatformBillingError } from '@/lib/platform-billing/http';
import {
  createPlatformCheckoutSession,
  createPlatformTopupCheckoutSession,
} from '@/lib/platform-billing/service';
import { allMethods } from '@/server/next-shim';
import { withAuth } from '@/lib/withAuth';

const checkoutInput = z
  .object({
    plan: z.enum(['starter', 'pro', 'starter_v2', 'growth_v2', 'studio_v2']).optional(),
    interval: z.enum(['month', 'year']).optional().default('month'),
    topupDollars: z
      .union([
        z.literal(5),
        z.literal(10),
        z.literal(20),
        z.literal(25),
        z.literal(50),
        z.literal(100),
      ])
      .optional(),
  })
  .strict();

async function platformCheckoutHandler(req: any, res: any) {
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
  const parsed = checkoutInput.safeParse(req.body ?? {});
  if (!parsed.success) {
    return jsonError(res, {
      code: 'invalid_checkout_request',
      message: 'Checkout accepts an optional plan tier or valid top-up pack.',
      httpStatus: 422,
    });
  }
  // Attribution handoff: the tracker drops _ts_vid / _ts_sid as first-party
  // cookies on arcops.cc, so the browser that pays already carries them. Sending
  // them through checkout is what lets the charge resolve to the visit that
  // produced it instead of landing in the unattributed bucket.
  const tracking = {
    visitorId: typeof req.cookies?._ts_vid === 'string' ? req.cookies._ts_vid : null,
    sessionId: typeof req.cookies?._ts_sid === 'string' ? req.cookies._ts_sid : null,
  };
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  return withTenant(req, res, async (tdb) => {
    await tdb.assertSiteInOrg(siteId);
    try {
      if (parsed.data.topupDollars !== undefined) {
        const headerKey =
          typeof req.headers?.['idempotency-key'] === 'string'
            ? req.headers['idempotency-key']
            : undefined;
        const topupSession = await createPlatformTopupCheckoutSession({
          orgId: tdb.orgId,
          siteId,
          billingEmail: req.user.email,
          amountDollars: parsed.data.topupDollars,
          idempotencyKey: headerKey,
          tracking,
        });
        void logAudit({
          user: req.user,
          req,
          siteId,
          action: 'platform_billing.topup_checkout_created',
          targetType: 'site',
          targetId: siteId,
          metadata: {
            checkout_session_id: topupSession.id,
            amount_dollars: parsed.data.topupDollars,
          },
        });
        return res.status(200).json({
          checkout_url: topupSession.url,
          expires_at: topupSession.expiresAt.toISOString(),
          reused: false,
        });
      }
      const plan = parsed.data.plan;
      const interval = parsed.data.interval;
      const session = await createPlatformCheckoutSession({
        orgId: tdb.orgId,
        siteId,
        billingEmail: req.user.email,
        plan,
        interval,
        tracking,
      });
      void logAudit({
        user: req.user,
        req,
        siteId,
        action: session.reused
          ? 'platform_billing.checkout_reused'
          : 'platform_billing.checkout_created',
        targetType: 'site',
        targetId: siteId,
        metadata: {
          checkout_session_id: session.id,
          plan: plan ?? 'default',
          interval,
        },
      });
      return res.status(200).json({
        checkout_url: session.url,
        expires_at: session.expiresAt.toISOString(),
        reused: session.reused,
      });
    } catch (error) {
      return sendPlatformBillingError(res, error);
    }
  });
}

export const Route = createFileRoute('/api/sites/$id/billing/checkout')({
  server: { handlers: allMethods(withAuth(platformCheckoutHandler)) },
});
