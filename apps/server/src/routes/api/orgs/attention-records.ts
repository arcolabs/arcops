import { createFileRoute } from '@tanstack/react-router';

import { allMethods } from '@/server/next-shim';
import { jsonError } from '@/lib/api-error';
import { withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

// GET /api/orgs/attention-records?site_id=...&status=open|resolved&kind=...&before_id=...&limit=...
//
// Workspace-scoped list of durable attention/decision records: every record
// of the request's org across all its sites, filterable down to one site.
// Tenancy comes from the authenticated request itself (withTenant resolves
// the org from req.org); when a site filter is given it must belong to the
// org (assertSiteInOrg), so cross-org filtering is a 404, never a leak.
async function orgAttentionRecordsHandler(req: any, res: any) {
  return withTenant(req, res, async (tdb) => {
    const siteId = req.query.site_id !== undefined ? Number(req.query.site_id) : undefined;
    if (siteId !== undefined) {
      if (!Number.isInteger(siteId) || siteId <= 0) {
        return jsonError(res, { code: 'not_found', message: 'Site not found.', httpStatus: 404 });
      }
      await tdb.assertSiteInOrg(siteId);
    }
    const status =
      req.query.status === 'open' || req.query.status === 'resolved' ? req.query.status : undefined;
    if (req.query.status !== undefined && !status) {
      return jsonError(res, {
        code: 'invalid_attention_status',
        message: 'status must be "open" or "resolved".',
        httpStatus: 422,
      });
    }
    const beforeId = req.query.before_id !== undefined ? Number(req.query.before_id) : undefined;
    if (beforeId !== undefined && (!Number.isInteger(beforeId) || beforeId <= 0)) {
      return jsonError(res, {
        code: 'invalid_cursor',
        message: 'Cursor is invalid.',
        httpStatus: 422,
      });
    }
    const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
    if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) {
      return jsonError(res, {
        code: 'invalid_limit',
        message: 'limit must be a positive integer.',
        httpStatus: 422,
      });
    }
    const { records, nextCursor } = await tdb.listAttentionRecords({
      siteId,
      status,
      kind: typeof req.query.kind === 'string' ? req.query.kind : undefined,
      beforeId,
      limit,
    });
    return res.status(200).json({ attention_records: records, next_cursor: nextCursor });
  });
}

const routeHandler = withAuthOrToken(orgAttentionRecordsHandler, {
  requiredScope: { GET: 'read' },
});

export const Route = createFileRoute('/api/orgs/attention-records')({
  server: { handlers: allMethods(routeHandler) },
});
