import { createFileRoute } from '@tanstack/react-router';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { withTenant } from '@/lib/db/tenant';
import { jsonError, methodNotAllowed } from '@/lib/api-error';
import { allMethods } from '@/server/next-shim';
import { EVENT_API_VERSION } from '@/lib/events/types';
import { presentDelivery } from '@/lib/events/endpoint-config';

// GET /api/events/:id (design §8): one event (by external evt_ uid) WITH its
// per-endpoint delivery state. The event object mirrors the §3 webhook
// envelope so consumers see exactly what was POSTed.
async function eventHandler(req: any, res: any) {
  return withTenant(req, res, async (tdb) => {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);

    const eventUid = String(req.query.id ?? '');
    const event = await tdb.getOutboundEventByUid(eventUid);
    if (!event) {
      return jsonError(res, {
        code: 'event_not_found',
        message: 'Event not found.',
        httpStatus: 404,
      });
    }

    const deliveries = await tdb.listDeliveriesForEvent(Number(event.id));

    return res.status(200).json({
      event: {
        id: event.event_uid,
        type: event.event_type,
        api_version: EVENT_API_VERSION,
        created_at: event.created_at,
        site: event.site_id != null ? { id: event.site_id, domain: event.site_domain } : null,
        data: event.payload_json,
      },
      deliveries: deliveries.map(presentDelivery),
    });
  });
}

const handler = withAuthOrToken(eventHandler, { requiredScope: { GET: 'read' } });

export const Route = createFileRoute('/api/events/$id')({
  server: { handlers: allMethods(handler) },
});
