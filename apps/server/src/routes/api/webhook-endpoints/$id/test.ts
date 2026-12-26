import { createFileRoute } from '@tanstack/react-router';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { withTenant } from '@/lib/db/tenant';
import { jsonError, methodNotAllowed } from '@/lib/api-error';
import { allMethods } from '@/server/next-shim';
import { deliverDeliveryById } from '@/lib/events/runner';
import { presentDelivery } from '@/lib/events/endpoint-config';

// POST /api/webhook-endpoints/:id/test (design §7): fire a real `ping` event
// at exactly this endpoint and deliver it synchronously — the CLI verb
// `arcops webhook test` confirms the whole path (signature, SSRF guard,
// transport, consumer response) end-to-end instead of waiting for a tick.
//
// The ping goes through the SAME deliverOne state machine as the async
// runner, so the delivery row's last_http_status / last_error are the
// diagnostic record. The HTTP status of THIS response is about the API call,
// not the delivery — a failed ping is 200 with delivery.status='failed'.
async function webhookEndpointTestHandler(req: any, res: any) {
  return withTenant(req, res, async (tdb) => {
    if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);

    const endpointUid = String(req.query.id ?? '');
    const endpoint = await tdb.getNotificationEndpoint(endpointUid);
    if (!endpoint) {
      return jsonError(res, {
        code: 'endpoint_not_found',
        message: 'Event destination not found.',
        httpStatus: 404,
      });
    }
    if (endpoint.status !== 'active') {
      return jsonError(res, {
        code: 'endpoint_not_active',
        message: `Endpoint is ${endpoint.status}; re-enable it before testing.`,
        httpStatus: 409,
        detail: { endpoint_id: endpointUid, status: endpoint.status },
      });
    }

    const ping = await tdb.createTestPingDelivery(endpointUid);
    if (!ping) {
      return jsonError(res, {
        code: 'endpoint_not_found',
        message: 'Event destination not found.',
        httpStatus: 404,
      });
    }

    const outcome = await deliverDeliveryById(ping.deliveryId);
    const delivery = await tdb.getDeliveryForOrg(ping.deliveryId);

    return res.status(200).json({
      event_id: ping.eventUid,
      outcome,
      delivery: delivery ? presentDelivery(delivery) : null,
    });
  });
}

const handler = withAuthOrToken(webhookEndpointTestHandler, {
  requiredScope: { POST: 'write' },
});

export const Route = createFileRoute('/api/webhook-endpoints/$id/test')({
  server: { handlers: allMethods(handler) },
});
