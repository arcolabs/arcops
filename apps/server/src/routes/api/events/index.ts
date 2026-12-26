import { createFileRoute } from '@tanstack/react-router';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { withTenant } from '@/lib/db/tenant';
import { badRequest, methodNotAllowed } from '@/lib/api-error';
import { allMethods } from '@/server/next-shim';

// GET /api/events (design §8): the org's append-only event log, newest first.
// Filters: ?type= (exact event type), ?site= (site_id), ?since= (ISO
// timestamp). Cursor pagination: ?cursor=<id from next_cursor>; the cursor is
// the numeric row id (monotonic), never the external evt_ uid.
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

async function eventsHandler(req: any, res: any) {
  return withTenant(req, res, async (tdb) => {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);

    const q = req.query;
    const limitRaw = q.limit != null ? Number(q.limit) : DEFAULT_LIMIT;
    if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > MAX_LIMIT) {
      return badRequest(res, {
        code: 'invalid_limit',
        message: `limit must be an integer between 1 and ${MAX_LIMIT}.`,
        detail: { limit: q.limit },
      });
    }
    const siteId = q.site != null ? Number(q.site) : undefined;
    if (q.site != null && (!Number.isInteger(siteId) || (siteId as number) < 1)) {
      return badRequest(res, {
        code: 'invalid_site',
        message: 'site must be a positive integer site id.',
        detail: { site: q.site },
      });
    }
    const since = q.since != null ? new Date(String(q.since)) : undefined;
    if (since != null && Number.isNaN(since.getTime())) {
      return badRequest(res, {
        code: 'invalid_since',
        message: 'since must be an ISO 8601 timestamp.',
        detail: { since: q.since },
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

    const rows = await tdb.listOutboundEvents({
      type: q.type != null ? String(q.type) : undefined,
      siteId,
      since,
      beforeId,
      limit: limitRaw,
    });

    const events = rows.map((r: any) => ({
      id: r.event_uid,
      type: r.event_type,
      site_id: r.site_id,
      data: r.payload_json,
      created_at: r.created_at,
    }));
    const last = rows[rows.length - 1] as any;
    return res.status(200).json({
      events,
      next_cursor: rows.length === limitRaw && last ? String(last.id) : null,
    });
  });
}

const handler = withAuthOrToken(eventsHandler, { requiredScope: { GET: 'read' } });

export const Route = createFileRoute('/api/events/')({
  server: { handlers: allMethods(handler) },
});
