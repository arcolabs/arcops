import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { db } from '@/lib/db';
import { sites } from '@/db/schema';
import { eq, sql } from 'drizzle-orm';
import { getSiteLink } from '@/lib/gsc';
import { resolveGscDateRange } from '@/lib/gsc-date-range';
import { numifyRows } from '@/lib/analytics';

const routeHandler = withAuth(async function handler(req, res) {
  const id = Number(req.query.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid site id' });
  const { page } = req.query;
  if (!page) return res.status(400).json({ error: 'page required' });
  const range = resolveGscDateRange(req.query);

  const [site] = await db.select({ id: sites.id }).from(sites).where(eq(sites.id, id));
  if (!site) return res.status(404).json({ error: 'Site not found' });

  const link = await getSiteLink(id);
  if (!link || link.status === 'disabled') return res.status(400).json({ error: 'Not linked' });

  // Pull from gsc_daily_query_page cache so this is instant — no extra API hit.
  const queries = await db.execute(sql`
    SELECT query,
      SUM(clicks) AS clicks,
      SUM(impressions) AS impressions,
      CASE WHEN SUM(impressions) > 0 THEN SUM(clicks) * 1.0 / SUM(impressions) ELSE 0 END AS ctr,
      CASE WHEN SUM(impressions) > 0 THEN SUM(position * impressions) * 1.0 / SUM(impressions) ELSE 0 END AS position
    FROM gsc_daily_query_page
    WHERE site_id = ${id} AND page = ${page} AND date >= ${range.from} AND date < ${range.toExclusive}
    GROUP BY query
    ORDER BY impressions DESC
    LIMIT 50
  `);

  return res.status(200).json({
    page,
    period: range.period,
    days: range.days,
    from: range.from,
    to: range.to,
    // SUM()/numeric columns arrive as strings — coerce so the share bars and
    // reduce() over impressions in PageQueryDetails don't string-concatenate.
    queries: numifyRows(queries as Record<string, unknown>[], [
      'clicks',
      'impressions',
      'ctr',
      'position',
    ]),
  });
});

export const Route = createFileRoute('/api/sites/$id/gsc/page-queries')({
  server: { handlers: allMethods(routeHandler) },
});
