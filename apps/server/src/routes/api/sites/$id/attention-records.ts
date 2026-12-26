import { createFileRoute } from '@tanstack/react-router';

import { allMethods } from '@/server/next-shim';
import { jsonError } from '@/lib/api-error';
import { withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

// GET /api/sites/:id/attention-records?status=open|resolved&kind=...&before_id=...&limit=...
//
// Site-scoped list of durable attention/decision records. Mirrors the auth
// level of the neighbouring organic-growth routes (withAuthOrToken read
// scope) and the tenancy of every migrated route (withTenant +
// assertSiteInOrg): a cross-org read is a 404, never a leak.
async function siteAttentionRecordsHandler(req: any, res: any) {
  const siteId = Number(req.query.id);
  if (!Number.isInteger(siteId) || siteId <= 0) {
    return jsonError(res, { code: 'not_found', message: 'Site not found.', httpStatus: 404 });
  }
  return withTenant(req, res, async (tdb) => {
    await tdb.assertSiteInOrg(siteId);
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

const routeHandler = withAuthOrToken(siteAttentionRecordsHandler, {
  requiredScope: { GET: 'read' },
});

export const Route = createFileRoute('/api/sites/$id/attention-records')({
  server: { handlers: allMethods(routeHandler) },
});
