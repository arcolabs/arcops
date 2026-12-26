import { createFileRoute } from '@tanstack/react-router';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { withTenant } from '@/lib/db/tenant';
import { badRequest, jsonError, methodNotAllowed } from '@/lib/api-error';
import { allMethods } from '@/server/next-shim';
import { presentDelivery } from '@/lib/events/endpoint-config';

// GET /api/webhook-endpoints/:id/deliveries (design §8: per-endpoint 投递日志,
// backs `arcops webhook deliveries` and the F3 log screen). Newest first;
// ?status=pending|succeeded|failed|dead, ?limit= (≤200), ?cursor=<last id>.
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const STATUSES = new Set(['pending', 'succeeded', 'failed', 'dead']);

async function endpointDeliveriesHandler(req: any, res: any) {
  return withTenant(req, res, async (tdb) => {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);

    const endpointUid = String(req.query.id ?? '');
    const endpoint = await tdb.getNotificationEndpoint(endpointUid);
    if (!endpoint) {
      return jsonError(res, {
        code: 'endpoint_not_found',
        message: 'Event destination not found.',
        httpStatus: 404,
      });
    }

    const q = req.query;
    const limit = q.limit != null ? Number(q.limit) : DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      return badRequest(res, {
        code: 'invalid_limit',
        message: `limit must be an integer between 1 and ${MAX_LIMIT}.`,
        detail: { limit: q.limit },
      });
    }
    const status = q.status != null ? String(q.status) : undefined;
    if (status != null && !STATUSES.has(status)) {
      return badRequest(res, {
        code: 'invalid_status',
        message: 'status must be one of pending, succeeded, failed, dead.',
        detail: { status: q.status },
      });
    }
    const beforeId = q.cursor != null ? Number(q.cursor) : undefined;
    if (q.cursor != null && (!Number.isInteger(beforeId) || (beforeId as number) < 1)) {
      return badRequest(res, {
        code: 'invalid_cursor',
        message: 'cursor must be the next_cursor value from a prior listing.',
        detail: { cursor: q.cursor },
      });
    }

    const rows = await tdb.listDeliveriesForEndpoint(endpoint.id, { status, beforeId, limit });
    const last = rows[rows.length - 1] as any;
    return res.status(200).json({
      deliveries: rows.map(presentDelivery),
      next_cursor: rows.length === limit && last ? String(last.id) : null,
    });
  });
}

const handler = withAuthOrToken(endpointDeliveriesHandler, {
  requiredScope: { GET: 'read' },
});

export const Route = createFileRoute('/api/webhook-endpoints/$id/deliveries')({
  server: { handlers: allMethods(handler) },
});
