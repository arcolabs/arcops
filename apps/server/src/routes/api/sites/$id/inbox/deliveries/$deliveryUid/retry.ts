import { createFileRoute } from '@tanstack/react-router';

import { ApiError, sendApiError, withApiErrorBoundary } from '@/lib/api-error';
import { logAudit } from '@/lib/audit';
import { withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

const handler = withApiErrorBoundary(
  async function handler(req: any, res: any) {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return sendApiError(
        res,
        new ApiError({
          code: 'method_not_allowed',
          httpStatus: 405,
          message: 'Method not allowed. POST is required.',
          detail: { allow: ['POST'] },
        }),
      );
    }
    const siteId = Number(req.query.id);
    const deliveryUid = String(req.query.deliveryUid ?? '');
    if (!Number.isFinite(siteId) || !deliveryUid) {
      return sendApiError(
        res,
        new ApiError({ code: 'invalid_delivery', httpStatus: 400, message: 'Invalid delivery.' }),
      );
    }

    return withTenant(req, res, async (tdb) => {
      const confirmDuplicateRisk = req.body?.confirmDuplicateRisk === true;
      const result = await tdb.retryInboxOutboundDelivery(siteId, deliveryUid, {
        allowUnknown: confirmDuplicateRisk,
      });
      if (!result) {
        return sendApiError(
          res,
          new ApiError({
            code: 'delivery_not_found',
            httpStatus: 404,
            message: 'Delivery not found.',
          }),
        );
      }
      if (result.previousStatus === 'failed' && result.blockedCode === 'provider_binding_retired') {
        return sendApiError(
          res,
          new ApiError({
            code: 'delivery_binding_retired',
            httpStatus: 409,
            message:
              'The accepted provider binding was retired. Send a new message through the current channel instead.',
          }),
        );
      }
      if (result.delivery.status !== 'queued') {
        const unknown = result.previousStatus === 'unknown';
        return sendApiError(
          res,
          new ApiError({
            code: unknown ? 'delivery_outcome_unknown' : 'delivery_not_retryable',
            httpStatus: 409,
            message: unknown
              ? 'Delivery outcome is unknown. Automatic retry is blocked to prevent a duplicate email.'
              : `A ${result.previousStatus} delivery cannot be retried.`,
          }),
        );
      }
      void logAudit({
        user: req.user,
        req,
        siteId,
        action: 'inbox.delivery.retry',
        targetType: 'inbox_delivery',
        targetId: deliveryUid,
        metadata: { previousStatus: result.previousStatus, confirmDuplicateRisk },
      });
      void import('@/lib/inbox-delivery-runner')
        .then(({ kickInboxDeliveryRunner }) => kickInboxDeliveryRunner())
        .catch((err) => console.error('[Inbox Delivery] retry kick failed:', err));
      return res.status(202).json({ delivery: result.delivery });
    });
  },
  { fallbackCode: 'internal', logLabel: 'inbox delivery retry' },
);

const routeHandler = withAuthOrToken(handler, {
  requiredScope: { POST: 'send' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/inbox/deliveries/$deliveryUid/retry')({
  server: { handlers: allMethods(routeHandler) },
});
