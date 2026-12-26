import { createFileRoute } from '@tanstack/react-router';

import { ApiError, sendApiError, withApiErrorBoundary } from '@/lib/api-error';
import { withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

const handler = withApiErrorBoundary(
  async function handler(req: any, res: any) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return sendApiError(
        res,
        new ApiError({
          code: 'method_not_allowed',
          httpStatus: 405,
          message: 'Method not allowed. GET is required.',
          detail: { allow: ['GET'] },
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
      const delivery = await tdb.getInboxOutboundDelivery(siteId, deliveryUid);
      if (!delivery) {
        return sendApiError(
          res,
          new ApiError({
            code: 'delivery_not_found',
            httpStatus: 404,
            message: 'Delivery not found.',
          }),
        );
      }
      return res.status(200).json({ delivery });
    });
  },
  { fallbackCode: 'internal', logLabel: 'inbox delivery read' },
);

const routeHandler = withAuthOrToken(handler, {
  requiredScope: { GET: 'read' },
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/sites/$id/inbox/deliveries/$deliveryUid')({
  server: { handlers: allMethods(routeHandler) },
});
