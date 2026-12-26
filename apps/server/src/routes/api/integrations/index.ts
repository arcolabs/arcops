import { createFileRoute } from '@tanstack/react-router';

import { allMethods } from '@/server/next-shim';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { jsonError, methodNotAllowed } from '@/lib/api-error';
import {
  IntegrationReadbackError,
  listIntegrationReadback,
} from '@/lib/integration-control-plane/readback';
import { sendIntegrationError } from '@/lib/integration-control-plane/errors';

function positiveSiteId(raw: unknown): number | null | 'invalid' {
  if (raw == null || raw === '') return null;
  const value = Array.isArray(raw) ? raw[0] : raw;
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : 'invalid';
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
  const siteId = positiveSiteId(req.query.site_id);
  if (siteId === 'invalid')
    return jsonError(res, {
      code: 'invalid_site_id',
      message: 'site_id must be a positive integer.',
      httpStatus: 400,
    });
  try {
    return res.status(200).json(await listIntegrationReadback({ orgId, siteId }));
  } catch (error) {
    if (error instanceof IntegrationReadbackError) {
      if (error.code === 'site_not_found')
        return jsonError(res, {
          code: error.code,
          message: error.message,
          httpStatus: error.httpStatus,
        });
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

export const Route = createFileRoute('/api/integrations/')({
  server: { handlers: allMethods(routeHandler) },
});
