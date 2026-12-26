import { createFileRoute } from '@tanstack/react-router';

import { allMethods } from '@/server/next-shim';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { jsonError, methodNotAllowed } from '@/lib/api-error';
import {
  doctorIntegrationReadback,
  IntegrationReadbackError,
} from '@/lib/integration-control-plane/readback';
import { sendIntegrationError } from '@/lib/integration-control-plane/errors';

function positiveSiteId(raw: unknown): number | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

const routeHandler = withAuthOrToken(async function handler(req: any, res: any) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  const orgId = req.org?.orgId;
  if (!orgId)
    return jsonError(res, {
      code: 'tenant_unbound',
      message: 'Workspace is not resolved.',
      httpStatus: 401,
    });
  const siteId = positiveSiteId(req.query.id);
  if (siteId == null)
    return jsonError(res, {
      code: 'invalid_site_id',
      message: 'site id must be a positive integer.',
      httpStatus: 400,
    });
  const grantUid = Array.isArray(req.query.grant_uid)
    ? req.query.grant_uid[0]
    : req.query.grant_uid;
  try {
    return res.status(200).json(
      await doctorIntegrationReadback({
        orgId,
        provider: req.query.provider,
        grantUid: typeof grantUid === 'string' && grantUid ? grantUid : null,
        siteId,
      }),
    );
  } catch (error) {
    if (error instanceof IntegrationReadbackError) {
      return jsonError(res, {
        code: error.code,
        message: error.message,
        httpStatus: error.httpStatus,
        detail: error.detail,
      });
    }
    return sendIntegrationError(res, 'provider_request_failed', error);
  }
});

export const Route = createFileRoute('/api/sites/$id/integrations/$provider/doctor')({
  server: { handlers: allMethods(routeHandler) },
});
