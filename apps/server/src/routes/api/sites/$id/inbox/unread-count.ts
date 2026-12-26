import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { db } from '@/lib/db';
import { getUnreadCount } from '@/lib/inbox';
import { methodNotAllowed, siteNotFound } from '@/lib/api-error';
import { eq } from 'drizzle-orm';
import { sites } from '@/db/schema';

const routeHandler = withAuth(
  async function handler(req, res) {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    const { id } = req.query;
    const [site] = await db
      .select({ id: sites.id })
      .from(sites)
      .where(eq(sites.id, Number(id)));
    if (!site) return siteNotFound(res, Number(id));

    return res.status(200).json({ count: await getUnreadCount(id as string) });
  },
  { requireFeature: 'unified_inbox' },
);

export const Route = createFileRoute('/api/sites/$id/inbox/unread-count')({
  server: { handlers: allMethods(routeHandler) },
});
