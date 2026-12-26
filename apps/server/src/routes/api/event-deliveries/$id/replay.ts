import { createFileRoute } from '@tanstack/react-router';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { withTenant } from '@/lib/db/tenant';
import { jsonError, methodNotAllowed } from '@/lib/api-error';
import { allMethods } from '@/server/next-shim';
import { replayDelivery } from '@/lib/events/replay';
import { presentDelivery } from '@/lib/events/endpoint-config';

// POST /api/event-deliveries/:id/replay (design §4): re-arm a failed/dead
// delivery (reset to pending, next_attempt_at=now) — the runner picks it up
// on the next tick. `:id` is the numeric delivery id (from `events show` /
// `webhook deliveries`), not an evt_/we_ uid.
async function deliveryReplayHandler(req: any, res: any) {
  return withTenant(req, res, async (tdb) => {
    if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);

    const deliveryId = Number(req.query.id);
    if (!Number.isInteger(deliveryId) || deliveryId < 1) {
      return jsonError(res, {
        code: 'invalid_delivery_id',
        message: 'Delivery id must be a positive integer.',
        httpStatus: 400,
        detail: { delivery_id: req.query.id },
      });
    }

    // Org boundary first (cross-org => 404), then the state check.
    const existing = await tdb.getDeliveryForOrg(deliveryId);
    if (!existing) {
      return jsonError(res, {
        code: 'delivery_not_found',
        message: 'Delivery not found.',
        httpStatus: 404,
        detail: { delivery_id: deliveryId },
      });
    }

    const replayed = await replayDelivery(deliveryId);
    if (!replayed) {
      return jsonError(res, {
        code: 'delivery_not_replayable',
        message: `Delivery is ${existing.status}; only failed or dead deliveries can be replayed.`,
        httpStatus: 409,
        detail: { delivery_id: deliveryId, status: existing.status },
      });
    }

    const refreshed = await tdb.getDeliveryForOrg(deliveryId);
    return res.status(200).json({ delivery: refreshed ? presentDelivery(refreshed) : null });
  });
}

const handler = withAuthOrToken(deliveryReplayHandler, {
  requiredScope: { POST: 'write' },
});

export const Route = createFileRoute('/api/event-deliveries/$id/replay')({
  server: { handlers: allMethods(handler) },
});
