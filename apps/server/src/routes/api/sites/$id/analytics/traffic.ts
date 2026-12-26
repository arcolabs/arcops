import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { and, asc, eq, gte, lte, sql } from 'drizzle-orm';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import {
  parseDateRange,
  getBreakdown,
  isTrafficDimension,
  TRAFFIC_DIMENSIONS,
} from '@/lib/analytics';
import { trendBucketSql, trendGranularity } from '@/lib/trend-granularity';
import { db } from '@/lib/db';
import { dailyStats, sites } from '@/db/schema';

const routeHandler = withAuthOrToken(async function handler(req: any, res: any) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { id: siteIdStr, group_by } = req.query;
  const siteId = Number(siteIdStr);
  if (!siteId) return res.status(400).json({ error: 'Invalid site id' });

  // v1: all authenticated users can query all non-archived sites (3-person team).
  const [site] = await db.select({ id: sites.id }).from(sites).where(eq(sites.id, siteId));
  if (!site) return res.status(404).json({ error: 'Site not found' });

  const range = parseDateRange(req.query);

  const dimension = group_by ?? 'source';
  if (dimension === 'day') {
    const granularity = trendGranularity(range);
    if (granularity !== 'day') {
      // Week/month buckets aggregate sessions directly: daily unique visitors
      // must never be summed into a larger bucket. Pageviews follow the rule in
      // lib/metrics/definitions.ts (pageview events, not sessions.page_count)
      // and keep their own bucket grid so a bucket containing pageviews but no
      // session that started in it still reports them; the daily branch below
      // reads daily_stats, which is incremented per pageview event.
      const rows = (await db.execute(sql`
        WITH session_buckets AS (
          SELECT ${trendBucketSql(sql`started_at`, granularity)} AS bucket,
                 COUNT(DISTINCT visitor_id) AS visitors,
                 COUNT(*) AS sessions
          FROM sessions
          WHERE site_id = ${siteId} AND started_at BETWEEN ${range.fromDt} AND ${range.toDt}
          GROUP BY bucket
        ),
        page_buckets AS (
          SELECT ${trendBucketSql(sql`timestamp`, granularity)} AS bucket,
                 COUNT(*) AS pageviews
          FROM page_views
          WHERE site_id = ${siteId} AND timestamp BETWEEN ${range.fromDt} AND ${range.toDt}
          GROUP BY bucket
        )
        SELECT COALESCE(sb.bucket, pb.bucket) AS bucket,
               COALESCE(sb.visitors, 0) AS visitors,
               COALESCE(sb.sessions, 0) AS sessions,
               COALESCE(pb.pageviews, 0) AS pageviews
        FROM session_buckets sb
        FULL OUTER JOIN page_buckets pb ON pb.bucket = sb.bucket
        ORDER BY bucket ASC
      `)) as any[];
      return res.status(200).json({
        granularity,
        buckets: rows.map((row) => ({
          bucket: row.bucket,
          visitors: Number(row.visitors ?? 0),
          sessions: Number(row.sessions ?? 0),
          pageviews: Number(row.pageviews ?? 0),
        })),
      });
    }
    const rows = await db
      .select({
        bucket: dailyStats.date,
        visitors: dailyStats.visitors,
        sessions: dailyStats.sessions,
        pageviews: dailyStats.pageViews,
      })
      .from(dailyStats)
      .where(
        and(
          eq(dailyStats.siteId, siteId),
          gte(dailyStats.date, range.from),
          lte(dailyStats.date, range.to),
        ),
      )
      .orderBy(asc(dailyStats.date));

    return res.status(200).json({
      buckets: rows.map((row) => ({
        bucket: row.bucket,
        visitors: Number(row.visitors ?? 0),
        sessions: Number(row.sessions ?? 0),
        pageviews: Number(row.pageviews ?? 0),
      })),
    });
  }
  if (!isTrafficDimension(dimension)) {
    return res.status(400).json({
      error: `Invalid group_by: ${dimension}. Allowed: day, ${Object.keys(TRAFFIC_DIMENSIONS).join(', ')}`,
    });
  }

  const [sessionRows, pageviewRows] = await Promise.all([
    getBreakdown(siteId, range, 'sessions', dimension),
    getBreakdown(siteId, range, 'pageviews', dimension),
  ]);

  // Merge sessions and pageviews by bucket (groupField value)
  const sessionsMap = new Map((sessionRows as any[]).map((r) => [r.name, Number(r.count)]));
  const pageviewsMap = new Map((pageviewRows as any[]).map((r) => [r.name, Number(r.count)]));

  const allBuckets = new Set([...sessionsMap.keys(), ...pageviewsMap.keys()]);
  const buckets = Array.from(allBuckets)
    .sort()
    .map((bucket) => ({
      bucket,
      sessions: sessionsMap.get(bucket) ?? 0,
      pageviews: pageviewsMap.get(bucket) ?? 0,
    }));

  res.status(200).json({ buckets });
});

export const Route = createFileRoute('/api/sites/$id/analytics/traffic')({
  server: { handlers: allMethods(routeHandler) },
});
