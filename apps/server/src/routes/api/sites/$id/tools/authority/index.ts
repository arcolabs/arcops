import { createFileRoute } from '@tanstack/react-router';
import { jsonError, methodNotAllowed, withApiErrorBoundary } from '@/lib/api-error';
import { withTenant } from '@/lib/db/tenant';
import { mapAuthoritySnapshotRow } from '@/lib/tool-gateway/authority-snapshot-dto';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

export const siteToolsAuthorityHandler = withApiErrorBoundary(async function handler(
  req: any,
  res: any,
) {
  if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);

  const siteId = Number(req.query?.id ?? req.params?.id);
  if (!Number.isSafeInteger(siteId) || siteId <= 0) {
    return jsonError(res, {
      code: 'invalid_site_id',
      message: 'Invalid site id.',
      httpStatus: 400,
    });
  }

  return withTenant(req, res, async (tdb) => {
    const site = (await tdb.siteWithSignals(siteId)) as {
      id: number;
      name: string;
      domain: string;
    } | null;
    if (!site) {
      return jsonError(res, {
        code: 'site_not_found',
        message: 'Site not found.',
        httpStatus: 404,
      });
    }
    const rows = await tdb.authoritySnapshot(siteId).list(1);
    const latest = rows[0] ? mapAuthoritySnapshotRow(rows[0]) : null;
    return res.status(200).json({
      site: { id: site.id, name: site.name, domain: site.domain },
      snapshot: latest,
      usage: null,
    });
  });
});

export const routeHandler = withAuthOrToken(siteToolsAuthorityHandler, {
  requiredScope: 'read',
});

export const Route = createFileRoute('/api/sites/$id/tools/authority/')({
  server: { handlers: allMethods(routeHandler) },
});
