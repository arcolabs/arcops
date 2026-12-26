import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { listWorkspaceAgentOverview } from '@/lib/agent-jobs';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

export function createAgentOverviewHandler(
  deps: {
    db?: typeof systemDb;
    withTenantFn?: typeof withTenant;
    listOverviewFn?: typeof listWorkspaceAgentOverview;
  } = {},
) {
  const db = deps.db ?? systemDb;
  const tenantFn = deps.withTenantFn ?? withTenant;
  const listOverview = deps.listOverviewFn ?? listWorkspaceAgentOverview;

  return withApiErrorBoundary(async function handler(req: any, res: any) {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);

    return tenantFn(req, res, async (tdb) => {
      const rawLimit = req.query?.limit;
      let limit: number | undefined;
      if (rawLimit !== undefined && rawLimit !== '') {
        const parsed = Number(Array.isArray(rawLimit) ? rawLimit[0] : rawLimit);
        if (Number.isFinite(parsed)) {
          limit = parsed;
        }
      }

      const overview = await listOverview(db, {
        orgId: tdb.orgId,
        limit,
        viewerUserId: req.user?.viaSession ? (req.user?.baUserId ?? null) : null,
      });
      return res.status(200).json(overview);
    });
  });
}

export const handler = createAgentOverviewHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: 'read',
  requireFeature: 'unified_inbox',
});

export const Route = createFileRoute('/api/agent/overview')({
  server: { handlers: allMethods(routeHandler) },
});
