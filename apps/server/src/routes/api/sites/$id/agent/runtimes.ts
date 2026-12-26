import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { badRequest, methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { listAgentRuntimesForSite } from '@/lib/agent-jobs';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

export function createSiteRuntimesHandler(
  deps: {
    db?: typeof systemDb;
    verifySiteAccess?: (req: any, res: any, siteId: number) => Promise<string | undefined>;
  } = {},
) {
  const db = deps.db ?? systemDb;
  const verifySite =
    deps.verifySiteAccess ??
    (async (req: any, res: any, siteId: number) => {
      let orgId: string | undefined;
      await withTenant(req, res, async (tdb) => {
        await tdb.assertSiteInOrg(siteId);
        orgId = tdb.orgId;
      });
      return orgId;
    });

  return withApiErrorBoundary(async function handler(req: any, res: any) {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);

    const siteId = Number(req.query?.id ?? req.params?.id);
    if (!Number.isSafeInteger(siteId) || siteId <= 0) {
      return badRequest(res, { code: 'invalid_site_id', message: 'Invalid site id.' });
    }

    const orgId = await verifySite(req, res, siteId);
    if (!orgId) return;

    const runtimes = await listAgentRuntimesForSite(db, {
      orgId,
      siteId,
      siteConstraint: req.org?.siteConstraint ?? null,
      siteConstraints: req.org?.siteConstraints ?? null,
    });
    return res.status(200).json({ runtimes });
  });
}

export const handler = createSiteRuntimesHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: 'read',
  requireFeature: 'unified_inbox',
  allowAgentRuntime: true,
});

export const Route = createFileRoute('/api/sites/$id/agent/runtimes')({
  server: { handlers: allMethods(routeHandler) },
});
