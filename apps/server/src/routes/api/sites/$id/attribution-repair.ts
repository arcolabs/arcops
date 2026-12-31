import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { db } from '@/lib/db';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { sql } from 'drizzle-orm';
import { withAuth } from '@/lib/withAuth';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';

// Before the extractAttribution split landed, upsertCustomer wrote the
// checkout session's UTM into BOTH first_* and last_* fields. Every
// multi-session visitor has wrong first-touch attribution as a result —
// first_utm_source reads last-touch, first_session_id points at the
// checkout session (not acquisition), so overview.ts + revenue-journey.ts
// show the checkout device/country/entry_page under an "acquisition" label.
//
// This endpoint rebuilds first_* from each visitor's earliest session,
// site-scoped, idempotent. Only updates rows where at least one first_*
// field would actually change, so re-running is cheap and the response
// count is meaningful.
//
// Does NOT touch customers with first_visitor_id IS NULL — that's the
// attribution-backfill endpoint's job (it matches by email first, then
// inherits from earliest session). Does NOT touch last_*.

const routeHandler = withAuth(async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const siteId = Number(req.query.id);
  if (!Number.isFinite(siteId)) {
    return res.status(400).json({ error: 'Invalid site id' });
  }
  if (!(await siteInRequestOrg(req, siteId))) {
    return res.status(404).json({ error: 'Site not found' });
  }
  if (!(await requireCurrentOrgAdminActor(req))) {
    return workspaceAdminRequired(res);
  }

  // Single SQL statement: DISTINCT ON picks the earliest session per
  // visitor (cheapest way to get one row per group with the min-timestamp
  // row's full projection). The IS DISTINCT FROM chain filters to rows
  // that would actually change — operators running this weekly won't
  // pound the same customer records over and over.
  const updated = (await db.execute(sql`
    UPDATE stripe_customers AS sc
    SET first_session_id = s.id,
        first_utm_source = s.utm_source,
        first_utm_medium = s.utm_medium,
        first_utm_campaign = s.utm_campaign,
        first_referrer_domain = s.referrer_domain,
        first_landing_path = s.entry_page,
        updated_at = now()
    FROM (
      SELECT DISTINCT ON (visitor_id)
             visitor_id, id, utm_source, utm_medium, utm_campaign,
             referrer_domain, entry_page
      FROM sessions
      WHERE site_id = ${siteId}
      ORDER BY visitor_id, started_at ASC
    ) AS s
    WHERE sc.site_id = ${siteId}
      AND sc.first_visitor_id IS NOT NULL
      AND sc.first_visitor_id = s.visitor_id
      AND (
           sc.first_session_id       IS DISTINCT FROM s.id
        OR sc.first_utm_source       IS DISTINCT FROM s.utm_source
        OR sc.first_utm_medium       IS DISTINCT FROM s.utm_medium
        OR sc.first_utm_campaign     IS DISTINCT FROM s.utm_campaign
        OR sc.first_referrer_domain  IS DISTINCT FROM s.referrer_domain
        OR sc.first_landing_path     IS DISTINCT FROM s.entry_page
      )
    RETURNING sc.stripe_customer_id
  `)) as Array<{ stripe_customer_id: string }>;

  res.status(200).json({
    repaired: updated.length,
  });
});

export const Route = createFileRoute('/api/sites/$id/attribution-repair')({
  server: { handlers: allMethods(routeHandler) },
});
