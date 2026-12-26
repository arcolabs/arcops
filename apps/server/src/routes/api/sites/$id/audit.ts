import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { withTenant } from '@/lib/db/tenant';
import type { AuditEventSummary } from '@/lib/db/audit-events';
import { toAuditLegacyEntry } from '@/lib/audit-legacy-view';

// §8.3.2 ③ - per-site send/write scope operation audit. Backs the
// `arcops audit ls <site>` CLI verb (the "what did my agent do for this site"
// product feature). Read-only, org-scoped via withTenant, cross-org site ->
// 404 (assertSiteInOrg). Each row carries the api-key
// attribution (api_key_id + scope) so the operator can see which agent/key
// performed each audited operation.
//
// The org_id/site_id columns ship via the §8.3.2 migration (T2 generate-only);
// a pre-migration deployment raises 42703 -> withTenant translates to 503
// tenant_bootstrap_pending (feature dormant until the migration is applied).
export async function siteAuditHandler(req: any, res: any) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const siteId = Number(req.query.id);
  if (!Number.isFinite(siteId)) {
    return res.status(404).json({ error: 'Site not found' });
  }

  // Clamp to [1, 1000]: the lower bound is mandatory because PostgreSQL rejects
  // a negative `LIMIT` with `LIMIT must not be negative` (PG 17 — verified
  // against `postgres:17-alpine`; only NULL, not negative, means "no limit").
  // Without the lower bound, a caller-supplied `?limit=-5` would surface as an
  // unhandled 500 instead of a clean bounded response. Matches the lower-
  // bounded clamp every sibling route uses (flow / revenue-journey /
  // inbox-threads / platform-billing).
  const limit = Math.min(Math.max(parseInt(req.query.limit as string, 10) || 200, 1), 1000);

  return withTenant(req, res, async (tdb) => {
    await tdb.assertSiteInOrg(siteId);
    // The ledger answers at most 200 rows per request, while this path's own
    // contract is a ceiling of 1000: the cross-tenant suite seeds 1001 rows and
    // asserts exactly 1000 come back (caught here on 2026-09-16, when reading one
    // ledger page silently shrank a contract that predates the ledger). The compat
    // path therefore pages through the cursor until it has what was asked for.
    const LEDGER_PAGE = 200;
    const events: AuditEventSummary[] = [];
    let beforeId: number | undefined;
    while (events.length < limit) {
      const page = await tdb.listAuditEvents({
        siteId,
        limit: Math.min(LEDGER_PAGE, limit - events.length),
        beforeId,
      });
      events.push(...page.events);
      if (page.nextCursor == null || page.events.length === 0) break;
      beforeId = page.nextCursor;
    }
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
}

const routeHandler = withAuthOrToken(siteAuditHandler, { requiredScope: { GET: 'read' } });

export const Route = createFileRoute('/api/sites/$id/audit')({
  server: { handlers: allMethods(routeHandler) },
});
