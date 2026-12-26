import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { ApiError, methodNotAllowed, sendApiError, withApiErrorBoundary } from '@/lib/api-error';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { getSiteOnboardingChecklist } from '@/lib/site-onboarding';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

function resolveAppOrigin(): string {
  return (
    (process.env.BETTER_AUTH_URL || 'https://arcops.cc').trim().replace(/\/+$/, '') ||
    'https://arcops.cc'
  );
}

export function createSiteOnboardingHandler(
  deps: {
    db?: typeof systemDb;
    withTenantFn?: typeof withTenant;
    getChecklistFn?: typeof getSiteOnboardingChecklist;
  } = {},
) {
  const db = deps.db ?? systemDb;
  const tenantFn = deps.withTenantFn ?? withTenant;
  const getChecklist = deps.getChecklistFn ?? getSiteOnboardingChecklist;

  return withApiErrorBoundary(async function handler(req: any, res: any) {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);

    const rawId = req.query?.id ?? req.params?.id;
    const siteId = Number(Array.isArray(rawId) ? rawId[0] : rawId);
    if (!Number.isSafeInteger(siteId) || siteId <= 0) {
      return sendApiError(
        res,
        new ApiError({ code: 'invalid_site_id', httpStatus: 400, message: 'Invalid site id.' }),
      );
    }

    return tenantFn(req, res, async (tdb) => {
      await tdb.assertSiteInOrg(siteId);
      const checklist = await getChecklist(db, {
        orgId: tdb.orgId,
        siteId,
        appOrigin: resolveAppOrigin(),
      });
      if (!checklist) {
        return sendApiError(
          res,
          new ApiError({ code: 'site_not_found', httpStatus: 404, message: 'Site not found.' }),
        );
      }
      return res.status(200).json(checklist);
    });
  });
}

export const handler = createSiteOnboardingHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { GET: 'read' },
});

export const Route = createFileRoute('/api/sites/$id/onboarding')({
  server: { handlers: allMethods(routeHandler) },
});
