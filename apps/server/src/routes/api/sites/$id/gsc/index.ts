import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { db } from '@/lib/db';
import { sites } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import { alpha3ToAlpha2 } from '@/lib/iso-countries';

const routeHandler = withAuthOrToken(async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const siteId = Number(req.query.id);
  if (!Number.isInteger(siteId) || siteId <= 0)
    return res.status(400).json({ error: 'Invalid site id' });

  const [site] = await db.select({ id: sites.id }).from(sites).where(eq(sites.id, siteId));
  if (!site) return res.status(404).json({ error: 'Site not found' });

  const dim = (req.query.dim as string) || 'query';
  if (!['query', 'page', 'country'].includes(dim)) {
    return res.status(400).json({ error: 'dim must be query|page|country' });
  }

  const days = Math.max(1, Math.min(Number(req.query.days) || 30, 365));
  const limit = Math.min(Number(req.query.limit) || 20, 100);
  const page =
    typeof req.query.page === 'string' && req.query.page.trim() ? req.query.page.trim() : null;
  if (page && dim !== 'query') {
    return res.status(400).json({ error: 'page filter is only valid with dim=query' });
  }
  const daysP1 = days + 1;

  let rows: Record<string, unknown>[];

  if (dim === 'query') {
    // Cannibalization probe: when ?page= is set, switch from gsc_daily (query-only
    // daily) to gsc_daily_query_page (the cross table) and filter to that page.
    // Counts will be lower than the unfiltered view because Google withholds
    // more rows under privacy thresholds when query+page are both requested.
    const result = page
      ? await db.execute(sql`
          SELECT
            query,
            SUM(clicks) AS clicks,
            SUM(impressions) AS impressions,
            CASE WHEN SUM(impressions) > 0 THEN SUM(clicks) * 1.0 / SUM(impressions) ELSE 0 END AS ctr,
            CASE WHEN SUM(impressions) > 0 THEN SUM(position * impressions) * 1.0 / SUM(impressions) ELSE 0 END AS position
          FROM gsc_daily_query_page
          WHERE site_id = ${siteId}
            AND page = ${page}
            AND date >= (now() - interval '${sql.raw(String(daysP1))} days')::date::text
            AND date < (now() - interval '1 days')::date::text
          GROUP BY query
          HAVING SUM(clicks) + SUM(impressions) > 0
          ORDER BY clicks DESC
          LIMIT ${limit}
        `)
      : await db.execute(sql`
          SELECT
            query,
            SUM(clicks) AS clicks,
            SUM(impressions) AS impressions,
            CASE WHEN SUM(impressions) > 0 THEN SUM(clicks) * 1.0 / SUM(impressions) ELSE 0 END AS ctr,
            CASE WHEN SUM(impressions) > 0 THEN SUM(position * impressions) * 1.0 / SUM(impressions) ELSE 0 END AS position
          FROM gsc_daily
          WHERE site_id = ${siteId}
            AND date >= (now() - interval '${sql.raw(String(daysP1))} days')::date::text
            AND date < (now() - interval '1 days')::date::text
          GROUP BY query
          HAVING SUM(clicks) + SUM(impressions) > 0
          ORDER BY clicks DESC
          LIMIT ${limit}
        `);
    rows = result as Record<string, unknown>[];
  } else if (dim === 'page') {
    const result = await db.execute(sql`
      SELECT
        page,
        SUM(clicks) AS clicks,
        SUM(impressions) AS impressions,
        CASE WHEN SUM(impressions) > 0 THEN SUM(clicks) * 1.0 / SUM(impressions) ELSE 0 END AS ctr,
        CASE WHEN SUM(impressions) > 0 THEN SUM(position * impressions) * 1.0 / SUM(impressions) ELSE 0 END AS position
      FROM gsc_daily_pages
      WHERE site_id = ${siteId}
        AND date >= (now() - interval '${sql.raw(String(daysP1))} days')::date::text
        AND date < (now() - interval '1 days')::date::text
      GROUP BY page
      HAVING SUM(clicks) + SUM(impressions) > 0
      ORDER BY clicks DESC
      LIMIT ${limit}
    `);
    rows = result as Record<string, unknown>[];
  } else {
    // country
    const result = await db.execute(sql`
      SELECT
        country,
        SUM(clicks) AS clicks,
        SUM(impressions) AS impressions
      FROM gsc_daily_countries
      WHERE site_id = ${siteId}
        AND date >= (now() - interval '${sql.raw(String(daysP1))} days')::date::text
        AND date < (now() - interval '1 days')::date::text
      GROUP BY country
      HAVING SUM(clicks) + SUM(impressions) > 0
      ORDER BY clicks DESC
      LIMIT ${limit}
    `);
    rows = (result as Record<string, unknown>[]).map((c) => ({
      ...c,
      country_code: alpha3ToAlpha2(c.country as string) || null,
    }));
  }

  res.status(200).json({ rows });
});

export const Route = createFileRoute('/api/sites/$id/gsc/')({
  server: { handlers: allMethods(routeHandler) },
});
