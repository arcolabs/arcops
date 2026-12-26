import { createFileRoute } from '@tanstack/react-router';

import { allMethods } from '@/server/next-shim';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { jsonError, methodNotAllowed } from '@/lib/api-error';
import {
  doctorIntegrationReadback,
  IntegrationReadbackError,
} from '@/lib/integration-control-plane/readback';
import { sendIntegrationError } from '@/lib/integration-control-plane/errors';

const routeHandler = withAuthOrToken(async function handler(req: any, res: any) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
  const orgId = req.org?.orgId;
  if (!orgId)
    return jsonError(res, {
      code: 'tenant_unbound',
      message: 'Workspace is not resolved.',
      httpStatus: 401,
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
      }),
    );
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

export const Route = createFileRoute('/api/integrations/$provider/doctor')({
  server: { handlers: allMethods(routeHandler) },
});
