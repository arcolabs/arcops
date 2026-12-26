import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { withTenant } from '@/lib/db/tenant';
import { toAuditLegacyEntry } from '@/lib/audit-legacy-view';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const limit = Math.min(parseInt(req.query.limit as string, 10) || 200, 1000);

  return withTenant(req, res, async (tdb) => {
    const { events } = await tdb.listAuditEvents({ limit });
    const entries = events.map((event) =>
      toAuditLegacyEntry({
        id: event.id,
        actor: event.actor,
        action: event.action,
        subject_type: event.subjectType,
        subject_id: event.subjectId,
        payload_json: event.payloadJson,
        occurred_at: event.occurredAt,
        created_at: event.createdAt,
        site_id: event.siteId,
      }),
    );
    return res.status(200).json({ entries });
  });
});

export const Route = createFileRoute('/api/audit/')({
  server: { handlers: allMethods(routeHandler) },
});
