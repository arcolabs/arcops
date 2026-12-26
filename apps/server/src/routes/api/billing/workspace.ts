import { createFileRoute } from '@tanstack/react-router';

import { jsonError, withApiErrorBoundary } from '@/lib/api-error';
import { withTenant } from '@/lib/db/tenant';
import { readWorkspacePlatformBillingView } from '@/lib/platform-billing/service';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

export function createWorkspaceBillingHandler(
  deps: {
    withTenantFn?: typeof withTenant;
    readViewFn?: typeof readWorkspacePlatformBillingView;
  } = {},
) {
  const tenantFn = deps.withTenantFn ?? withTenant;
  const readView = deps.readViewFn ?? readWorkspacePlatformBillingView;

  return withApiErrorBoundary(async function handler(req: any, res: any) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return jsonError(res, {
        code: 'method_not_allowed',
        message: 'Method not allowed.',
        httpStatus: 405,
      });
    }
    return tenantFn(req, res, async (tdb) => {
      return res.status(200).json(await readView(tdb.orgId));
    });
  });
}

export const handler = createWorkspaceBillingHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { GET: 'read' },
});

export const Route = createFileRoute('/api/billing/workspace')({
  server: { handlers: allMethods(routeHandler) },
});
