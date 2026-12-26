import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { jsonError } from '@/lib/api-error';
import { withTenant } from '@/lib/db/tenant';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

// GET /api/audit/events?actor=...&action=...&from=<iso>&to=<iso>&site_id=...&before_id=...&limit=...
//
// Read surface for the append-only durable audit log (audit_events). Org
// scope comes from the authenticated request (withTenant resolves the org
// from req.org); every predicate inside listAuditEvents carries the org, and
// a site filter must belong to the org (assertSiteInOrg), so a cross-org read
// is a 404, never a leak. The log itself is append-only: there is no update
// or delete verb here, and migration 0083's trigger rejects direct SQL
// mutation as well.
//
// Auth is `withAuthOrToken` with the same `read` scope the legacy
// `/api/sites/:id/audit` path requires (2026-09-16). The dashboard reads this
// with a session; `arcops audit ls` reads it with a read-scope API key, which
// is the whole point of the P5 cutover (docs/design/audit-ledger-consolidation.md):
// the CLI cannot move to a session-only surface. Adding the wrapper also enrolls
// this route in the cross-tenant suite's token-route sweep, which probes it with
// another org's key.
function parseIso(res: any, value: unknown, name: string): Date | undefined | null {
  if (value === undefined) return undefined;
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return null;
  return date;
}

const handler = withAuthOrToken(
  async function handler(req: any, res: any) {
    if (req.method !== 'GET') {
      return res.status(405).json({ error: 'Method not allowed' });
    }
    return withTenant(req, res, async (tdb) => {
      const siteId = req.query.site_id !== undefined ? Number(req.query.site_id) : undefined;
      if (siteId !== undefined) {
        if (!Number.isInteger(siteId) || siteId <= 0) {
          return jsonError(res, { code: 'not_found', message: 'Site not found.', httpStatus: 404 });
        }
        await tdb.assertSiteInOrg(siteId);
      }
      const from = parseIso(res, req.query.from, 'from');
      if (from === null) {
        return jsonError(res, {
          code: 'invalid_time_range',
          message: 'from must be an ISO 8601 timestamp.',
          httpStatus: 422,
        });
      }
      const to = parseIso(res, req.query.to, 'to');
      if (to === null) {
        return jsonError(res, {
          code: 'invalid_time_range',
          message: 'to must be an ISO 8601 timestamp.',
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
      const { events, nextCursor } = await tdb.listAuditEvents({
        siteId,
        actor: typeof req.query.actor === 'string' ? req.query.actor : undefined,
        action: typeof req.query.action === 'string' ? req.query.action : undefined,
        from: from ?? undefined,
        to: to ?? undefined,
        beforeId,
        limit,
      });
      // The filter's own options, so the client never has to hold a second,
      // hand-maintained copy of the action vocabulary. Computed on every page
      // deliberately: the scan is bounded and returning it only on the first page
      // would leave the client without options after "Load more". If a
      // workspace's log ever grows enough for that to matter, cache it here
      // rather than dropping it from paged responses.
      const actions = await tdb.listAuditEventActions({ siteId });
      return res.status(200).json({ events, next_cursor: nextCursor, actions });
    });
  },
  { requiredScope: { GET: 'read' } },
);

export const Route = createFileRoute('/api/audit/events/')({
  server: { handlers: allMethods(handler) },
});
