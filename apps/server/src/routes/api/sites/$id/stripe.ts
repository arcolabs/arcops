import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import {
  bindStripeSite,
  disconnectStripeSite,
  stripeDoctor,
  StripeControlPlaneError,
} from '@/lib/stripe-control-plane';
import { jsonError, siteNotFound } from '@/lib/api-error';
import { siteInRequestOrg } from '@/lib/db/tenant';

function errorResponse(res: any, error: unknown) {
  if (error instanceof StripeControlPlaneError) {
    return jsonError(res, {
      code: error.code,
      message: error.message,
      httpStatus: error.httpStatus,
    });
  }
  console.error('[Stripe integration] site_control_plane_failed');
  return jsonError(res, {
    code: 'provider_request_failed',
    message: 'The integration request failed. Try again later.',
    httpStatus: 502,
  });
}

const routeHandler = withAuthOrToken(
  async function handler(req: any, res: any) {
    const siteId = Number(req.query.id);
    if (!Number.isSafeInteger(siteId) || siteId <= 0)
      return jsonError(res, {
        code: 'invalid_site_id',
        message: 'Site id must be a positive integer.',
        httpStatus: 422,
      });
    if (!(await siteInRequestOrg(req, siteId))) {
      return siteNotFound(res, siteId);
    }
    if (req.method === 'GET') {
      try {
        return res.status(200).json(await stripeDoctor(siteId));
      } catch (error) {
        return errorResponse(res, error);
      }
    }
    const actor = await requireCurrentOrgAdminActor(req);
    if (!actor) return workspaceAdminRequired(res);
    if (req.method === 'PUT' || req.method === 'POST') {
      try {
        const result = await bindStripeSite({
          orgId: req.org.orgId,
          siteId,
          connectionUid: req.body?.connection_uid,
          webhookSecret: req.body?.webhook_secret,
          role: req.body?.role,
          createdByUserId: actor.baUserId,
          actor: { userId: req.user?.userId ?? null, email: req.user?.email || actor.baUserId },
        });
        return res.status(200).json({ binding: result });
      } catch (error) {
        return errorResponse(res, error);
      }
    }
    if (req.method === 'DELETE') {
      try {
        const rawBindingUid =
          req.body && Object.prototype.hasOwnProperty.call(req.body, 'binding_uid')
            ? req.body.binding_uid
            : req.query && Object.prototype.hasOwnProperty.call(req.query, 'binding_uid')
              ? req.query.binding_uid
              : undefined;
        let bindingUid: string | undefined;
        if (rawBindingUid !== undefined) {
          if (typeof rawBindingUid !== 'string' || !rawBindingUid.trim()) {
            return jsonError(res, {
              code: 'site_binding_invalid',
              message: 'binding_uid must be a non-empty string.',
              httpStatus: 422,
            });
          }
          bindingUid = rawBindingUid.trim();
        }
        const result = await disconnectStripeSite({
          orgId: req.org.orgId,
          siteId,
          bindingUid,
          actor: { userId: req.user?.userId ?? null, email: req.user?.email || actor.baUserId },
        });
        return res.status(200).json({ disconnected: true, ...result });
      } catch (error) {
        return errorResponse(res, error);
      }
    }
    res.setHeader('Allow', 'GET, PUT, POST, DELETE');
    return res.status(405).json({ error: 'Method not allowed' });
  },
  { requiredScope: { GET: 'read', POST: 'write', PUT: 'write', DELETE: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/stripe')({
  server: { handlers: allMethods(routeHandler) },
});
