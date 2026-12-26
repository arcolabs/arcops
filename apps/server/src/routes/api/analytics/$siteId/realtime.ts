import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { db } from '@/lib/db';
import { sql } from 'drizzle-orm';
import { withAuth } from '@/lib/withAuth';

const routeHandler = withAuth(async function handler(req: any, res: any) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { siteId } = req.query;
  // Org membership for this site is enforced fail-closed by the withAuth
  // wrapper (extractSiteIdFromRequest + siteInRequestOrg). The legacy
  // per-user verifySiteAccess gate was retired with sites.user_id.

  // Active visitors: most recent session per visitor with last_activity within 5 minutes
  const activeUsers = (await db.execute(sql`
    SELECT visitor_id, country, city, browser, os, device_type,
           entry_page, current_page, last_activity, duration, source
    FROM (
      SELECT DISTINCT ON (s.visitor_id)
             s.visitor_id, s.country, s.city, s.browser, s.os, s.device_type,
             s.entry_page, s.exit_page AS current_page, s.last_activity, s.duration,
             COALESCE(s.utm_source, s.referrer_domain, 'Direct') AS source
      FROM sessions s
      WHERE s.site_id = ${siteId} AND s.last_activity > now() - interval '5 minutes'
      ORDER BY s.visitor_id, s.last_activity DESC, s.id DESC
    ) latest
    ORDER BY last_activity DESC
    LIMIT 200
  `)) as any[];

  res.status(200).json({
    count: activeUsers.length,
    users: activeUsers,
  });
});

export const Route = createFileRoute('/api/analytics/$siteId/realtime')({
  server: { handlers: allMethods(routeHandler) },
});
