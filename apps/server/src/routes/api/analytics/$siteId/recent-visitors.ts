import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { withTenant } from '@/lib/db/tenant';

const WINDOW_HOURS = 24;

/**
 * The tier behind the live list: visitors seen in the last 24 hours, one row per
 * visitor. The live list answers "who is here now" over five minutes; this
 * answers "who was here today", and both open the same journey drawer.
 */
const routeHandler = withAuth(async function handler(req: any, res: any) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { siteId } = req.query;
  // withAuth pins the actor's org and withTenant scopes the query to it, so org
  // membership holds by construction rather than by a check written here.
  return withTenant(req, res, async (tdb) => {
    const users = await tdb.recentVisitorsByWindow(Number(siteId), WINDOW_HOURS);
    res.status(200).json({ count: users.length, users });
  });
});

export const Route = createFileRoute('/api/analytics/$siteId/recent-visitors')({
  server: { handlers: allMethods(routeHandler) },
});
