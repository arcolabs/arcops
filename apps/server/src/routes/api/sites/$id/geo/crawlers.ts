import { createFileRoute } from '@tanstack/react-router';
import { and, desc, eq, gte, lte, sql } from 'drizzle-orm';
import { siteAiCrawlerDaily, sites } from '@/db/schema';
import { buildAiMatchConditionSql } from '@/lib/ai-referrers';
import { parseDateRange } from '@/lib/analytics';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { runAndPersistGeoReadinessCheck } from '@/lib/geo/readiness';
import { getLatestReadinessCheck } from '@/lib/geo/service';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

const routeHandler = withAuthOrToken(
  async function handler(req: any, res: any) {
    if (req.method !== 'GET' && req.method !== 'POST') {
      return res.status(405).json({ error: 'Method not allowed' });
    }
    const siteId = Number(req.query.id);
    if (!Number.isFinite(siteId) || siteId <= 0) {
      return res.status(400).json({ error: 'Invalid site id' });
    }
    if (req.method === 'POST' && req.shareLink) {
      return res.status(403).json({ error: 'Shared report links are read-only.' });
    }
    const liveProbe = req.method === 'POST';

    return withTenant(req, res, async (tdb) => {
      const [site] = await systemDb
        .select({ id: sites.id, name: sites.name, domain: sites.domain })
        .from(sites)
        .where(and(eq(sites.id, siteId), eq(sites.orgId, tdb.orgId)))
        .limit(1);
      if (!site) return res.status(404).json({ error: 'Site not found' });

      const range = parseDateRange(req.query);
      const fromDate = range.fromDt.slice(0, 10);
      const toDate = range.toDt.slice(0, 10);

      let readiness: unknown = null;
      if (liveProbe && site.domain) {
        readiness = await runAndPersistGeoReadinessCheck(tdb.orgId, site.id, site.domain);
      } else {
        readiness = await getLatestReadinessCheck(tdb.orgId, site.id);
      }

      const aiCond = buildAiMatchConditionSql(sql`referrer_domain`, sql`utm_source`);
      const [botRows, prefixRows, aiSessRows, gscTopPages] = await Promise.all([
        systemDb
          .select({
            botName: siteAiCrawlerDaily.botName,
            botPurpose: siteAiCrawlerDaily.botPurpose,
            verification: siteAiCrawlerDaily.verification,
            requests: sql<number>`COALESCE(SUM(${siteAiCrawlerDaily.requests}), 0)::int`,
            status2xx: sql<number>`COALESCE(SUM(${siteAiCrawlerDaily.status2xx}), 0)::int`,
            status3xx: sql<number>`COALESCE(SUM(${siteAiCrawlerDaily.status3xx}), 0)::int`,
            status4xx: sql<number>`COALESCE(SUM(${siteAiCrawlerDaily.status4xx}), 0)::int`,
            status5xx: sql<number>`COALESCE(SUM(${siteAiCrawlerDaily.status5xx}), 0)::int`,
            bytesServed: sql<number>`COALESCE(SUM(${siteAiCrawlerDaily.bytesServed}), 0)::bigint`,
          })
          .from(siteAiCrawlerDaily)
          .where(
            and(
              eq(siteAiCrawlerDaily.orgId, tdb.orgId),
              eq(siteAiCrawlerDaily.siteId, siteId),
              gte(siteAiCrawlerDaily.date, fromDate),
              lte(siteAiCrawlerDaily.date, toDate),
            ),
          )
          .groupBy(
            siteAiCrawlerDaily.botName,
            siteAiCrawlerDaily.botPurpose,
            siteAiCrawlerDaily.verification,
          )
          .orderBy(desc(sql`SUM(${siteAiCrawlerDaily.requests})`))
          .catch(
            () =>
              [] as Array<{
                botName: string;
                botPurpose: string;
                verification: string;
                requests: number;
                status2xx: number;
                status3xx: number;
                status4xx: number;
                status5xx: number;
                bytesServed: number;
              }>,
          ),
        systemDb
          .select({
            pathPrefix: siteAiCrawlerDaily.pathPrefix,
            requests: sql<number>`COALESCE(SUM(${siteAiCrawlerDaily.requests}), 0)::int`,
            status2xx: sql<number>`COALESCE(SUM(${siteAiCrawlerDaily.status2xx}), 0)::int`,
            status4xx: sql<number>`COALESCE(SUM(${siteAiCrawlerDaily.status4xx}), 0)::int`,
          })
          .from(siteAiCrawlerDaily)
          .where(
            and(
              eq(siteAiCrawlerDaily.orgId, tdb.orgId),
              eq(siteAiCrawlerDaily.siteId, siteId),
              gte(siteAiCrawlerDaily.date, fromDate),
              lte(siteAiCrawlerDaily.date, toDate),
            ),
          )
          .groupBy(siteAiCrawlerDaily.pathPrefix)
          .orderBy(desc(sql`SUM(${siteAiCrawlerDaily.requests})`))
          .catch(
            () =>
              [] as Array<{
                pathPrefix: string;
                requests: number;
                status2xx: number;
                status4xx: number;
              }>,
          ),
        systemDb.execute(sql`
          SELECT COUNT(*)::int AS ai_sessions
          FROM sessions
          WHERE site_id = ${siteId}
            AND started_at BETWEEN ${range.fromDt} AND ${range.toDt}
            AND ${aiCond}
        `),
        systemDb
          .execute(sql`
            SELECT page, SUM(clicks)::int AS clicks
            FROM gsc_daily_pages
            WHERE site_id = ${siteId}
              AND date BETWEEN ${fromDate} AND ${toDate}
            GROUP BY page
            ORDER BY clicks DESC
            LIMIT 25
          `)
          .catch(() => [] as Array<{ page: string; clicks: number }>),
      ]);

      const search2xx = botRows
        .filter((r) => r.botPurpose === 'ai_search')
        .reduce((acc, r) => acc + Number(r.status2xx || 0), 0);
      const aiSessions = Number(
        (aiSessRows as unknown as Array<{ ai_sessions: number }>)[0]?.ai_sessions ?? 0,
      );
      const crawledPrefixes = new Set(prefixRows.map((p) => p.pathPrefix));

      const blindSpots = (gscTopPages as Array<{ page: string; clicks: number }>)
        .map((row) => {
          let prefix = '/';
          try {
            const seg = new URL(row.page).pathname.split('/').filter(Boolean)[0];
            prefix = seg ? `/${seg.toLowerCase()}` : '/';
          } catch {
            prefix = '/';
          }
          return { page: row.page, clicks: Number(row.clicks) || 0, path_prefix: prefix };
        })
        .filter((item) => !crawledPrefixes.has(item.path_prefix))
        .slice(0, 15);

      return res.status(200).json({
        site_id: site.id,
        site_domain: site.domain,
        window: { from: fromDate, to: toDate },
        live_probe_ran: liveProbe,
        readiness,
        bots: botRows,
        path_prefixes: prefixRows.slice(0, 30),
        crawl_to_referral_efficiency:
          search2xx > 0 ? Math.round((aiSessions / search2xx) * 10000) / 10000 : null,
        blind_spots: crawledPrefixes.size > 0 ? blindSpots : [],
      });
    });
  },
  { requiredScope: { GET: 'read', POST: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id/geo/crawlers')({
  server: { handlers: allMethods(routeHandler) },
});
