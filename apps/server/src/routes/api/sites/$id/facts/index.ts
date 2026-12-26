import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';
import { badRequest, methodNotAllowed } from '@/lib/api-error';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { getSiteFactSheet } from '@/lib/facts';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

export function createGetFactsHandler(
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

  return async function handler(req: any, res: any) {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);

    const siteId = Number(req.query?.id ?? req.params?.id);
    if (!Number.isSafeInteger(siteId) || siteId <= 0) {
      return badRequest(res, { code: 'invalid_site_id', message: 'Invalid site id.' });
    }

    const orgId = await verifySite(req, res, siteId);
    if (!orgId) return;

    const factSheet = await getSiteFactSheet(db, siteId);
    return res.status(200).json(factSheet);
  };
}

export const handler = createGetFactsHandler();

export const routeHandler = withAuthOrToken(handler, {
  requiredScope: { GET: 'read' },
  allowAgentRuntime: true,
});

export const Route = createFileRoute('/api/sites/$id/facts/')({
  server: { handlers: allMethods(routeHandler) },
});
