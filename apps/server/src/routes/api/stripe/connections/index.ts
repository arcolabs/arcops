import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import {
  createStripeConnection,
  listStripeConnections,
  StripeControlPlaneError,
} from '@/lib/stripe-control-plane';
import { jsonError } from '@/lib/api-error';

function errorResponse(res: any, error: unknown) {
  if (error instanceof StripeControlPlaneError) {
    return jsonError(res, {
      code: error.code,
      message: error.message,
      httpStatus: error.httpStatus,
    });
  }
  console.error('[Stripe integration] control_plane_failed');
  return jsonError(res, {
    code: 'provider_request_failed',
    message: 'The integration request failed. Try again later.',
    httpStatus: 502,
  });
}

const routeHandler = withAuthOrToken(
  async function handler(req: any, res: any) {
    const orgId = req.org?.orgId;
    if (!orgId)
      return jsonError(res, {
        code: 'tenant_unbound',
        message: 'Workspace is not resolved.',
        httpStatus: 401,
      });
    if (req.method === 'GET') {
      return res.status(200).json({ connections: await listStripeConnections(orgId) });
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return res.status(405).json({ error: 'Method not allowed' });
    }
    const actor = await requireCurrentOrgAdminActor(req);
    if (!actor) return workspaceAdminRequired(res);
    const apiToken = req.body?.api_token;
    try {
      const row = await createStripeConnection({
        orgId,
        apiToken,
        createdByUserId: actor.baUserId,
        actor: { userId: req.user?.userId ?? null, email: req.user?.email || actor.baUserId },
      });
      return res.status(201).json({
        connection: (await listStripeConnections(orgId)).find(
          (item) => item.connection_uid === row.connectionUid,
        ),
      });
    } catch (error) {
      return errorResponse(res, error);
    }
  },
  { requiredScope: { GET: 'read', POST: 'write' } },
);

export const Route = createFileRoute('/api/stripe/connections/')({
  server: { handlers: allMethods(routeHandler) },
});
