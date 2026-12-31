import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { db } from '@/lib/db';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { sql } from 'drizzle-orm';
import { parseDateRange } from '@/lib/analytics';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  const id = parseInt(req.query.id as string, 10);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid site id' });
  if (!(await siteInRequestOrg(req, id))) return res.status(404).json({ error: 'Site not found' });

  const range = parseDateRange(req.query);

  const names = await db.execute(sql`
    SELECT name, COUNT(*) AS count, COUNT(DISTINCT visitor_id) AS visitors
    FROM events
    WHERE site_id = ${id} AND timestamp BETWEEN ${range.fromDt} AND ${range.toDt}
    GROUP BY name
    ORDER BY count DESC
    LIMIT 200
  `);

  const pathnames = await db.execute(sql`
    SELECT pathname, COUNT(*) AS count, COUNT(DISTINCT visitor_id) AS visitors
    FROM page_views
    WHERE site_id = ${id} AND timestamp BETWEEN ${range.fromDt} AND ${range.toDt} AND pathname IS NOT NULL
    GROUP BY pathname
    ORDER BY count DESC
    LIMIT 200
  `);

  return res.status(200).json({ events: names, pageviews: pathnames });
});

export const Route = createFileRoute('/api/sites/$id/events/names')({
  server: { handlers: allMethods(routeHandler) },
});
