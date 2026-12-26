import { createFileRoute } from '@tanstack/react-router';
import { and, eq, sql } from 'drizzle-orm';
import { sites } from '@/db/schema';
import { AI_ENGINE_LABELS, buildAiEngineCaseSql, type AiEngineKey } from '@/lib/ai-referrers';
import { parseDateRange } from '@/lib/analytics';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { stripeOwnershipScopeCondition } from '@/lib/stripe-ownership-scope';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

const routeHandler = withAuthOrToken(
  async function handler(req: any, res: any) {
    if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });
    const siteId = Number(req.query.id);
    if (!Number.isFinite(siteId) || siteId <= 0) {
      return res.status(400).json({ error: 'Invalid site id' });
    }
    const touch = req.query.touch === 'last' ? 'last' : 'first';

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

      const sessionEngineSql = buildAiEngineCaseSql(sql`s.referrer_domain`, sql`s.utm_source`);
      const customerEngineSql =
        touch === 'last'
          ? buildAiEngineCaseSql(sql`sc.last_referrer_domain`, sql`sc.last_utm_source`)
          : buildAiEngineCaseSql(sql`sc.first_referrer_domain`, sql`sc.first_utm_source`);

      const scopeCh = stripeOwnershipScopeCondition(sql`${siteId}`, 'ch', { table: 'charges' });

      const [
        sessionRows,
        totalSessRows,
        revenueRows,
        totalRevRows,
        landingRows,
        gscTotals,
        gscPages,
      ] = await Promise.all([
        systemDb.execute(sql`
            SELECT
              ${sessionEngineSql} AS engine,
              COUNT(*)::int AS sessions,
              COUNT(DISTINCT s.visitor_id)::int AS visitors,
              AVG(CASE WHEN s.is_bounce THEN 1.0 ELSE 0.0 END)::float AS bounce_rate,
              COALESCE(AVG(s.duration), 0)::float AS avg_duration_sec
            FROM sessions s
            WHERE s.site_id = ${siteId}
              AND s.started_at BETWEEN ${range.fromDt} AND ${range.toDt}
              AND ${sessionEngineSql} IS NOT NULL
            GROUP BY engine
            ORDER BY sessions DESC
          `),
        systemDb.execute(sql`
            SELECT COUNT(*)::int AS total_sessions
            FROM sessions
            WHERE site_id = ${siteId}
              AND started_at BETWEEN ${range.fromDt} AND ${range.toDt}
          `),
        systemDb.execute(sql`
            SELECT
              ${customerEngineSql} AS engine,
              COALESCE(SUM(ch.amount_cents), 0)::bigint AS gross_cents,
              COUNT(*)::int AS charge_count,
              COUNT(DISTINCT ch.stripe_customer_id)::int AS paying_customers
            FROM stripe_charges ch
            INNER JOIN stripe_customers sc
              ON sc.site_id = ch.site_id AND sc.stripe_customer_id = ch.stripe_customer_id
            WHERE ch.site_id = ${siteId}
              AND ch.status = 'succeeded'
              AND ch.captured_at BETWEEN ${range.fromDt} AND ${range.toDt}
              AND ${customerEngineSql} IS NOT NULL${scopeCh}
            GROUP BY engine
            ORDER BY gross_cents DESC
          `),
        systemDb.execute(sql`
            SELECT COALESCE(SUM(ch.amount_cents), 0)::bigint AS total_gross_cents
            FROM stripe_charges ch
            WHERE ch.site_id = ${siteId}
              AND ch.status = 'succeeded'
              AND ch.captured_at BETWEEN ${range.fromDt} AND ${range.toDt}${scopeCh}
          `),
        systemDb.execute(sql`
            SELECT
              COALESCE(s.entry_page, '/') AS entry_page,
              ${sessionEngineSql} AS engine,
              COUNT(*)::int AS sessions
            FROM sessions s
            WHERE s.site_id = ${siteId}
              AND s.started_at BETWEEN ${range.fromDt} AND ${range.toDt}
              AND ${sessionEngineSql} IS NOT NULL
            GROUP BY entry_page, engine
            ORDER BY sessions DESC
            LIMIT 25
          `),
        systemDb
          .execute(sql`
              SELECT
                COALESCE(SUM(clicks), 0)::int AS clicks,
                COALESCE(SUM(impressions), 0)::int AS impressions
              FROM gsc_daily_ai_totals
              WHERE site_id = ${siteId}
                AND date BETWEEN ${fromDate} AND ${toDate}
            `)
          .catch(() => []),
        systemDb
          .execute(sql`
              SELECT
                page,
                SUM(clicks)::int AS clicks,
                SUM(impressions)::int AS impressions
              FROM gsc_daily_ai_pages
              WHERE site_id = ${siteId}
                AND date BETWEEN ${fromDate} AND ${toDate}
              GROUP BY page
              ORDER BY clicks DESC, impressions DESC
              LIMIT 15
            `)
          .catch(() => []),
      ]);

      const engineMap = new Map<
        AiEngineKey,
        {
          engine: AiEngineKey;
          label: string;
          sessions: number;
          visitors: number;
          bounce_rate: number;
          avg_duration_sec: number;
          gross_cents: number;
          charge_count: number;
          paying_customers: number;
        }
      >();

      for (const row of sessionRows as unknown as Array<{
        engine: AiEngineKey;
        sessions: number;
        visitors: number;
        bounce_rate: number;
        avg_duration_sec: number;
      }>) {
        engineMap.set(row.engine, {
          engine: row.engine,
          label: AI_ENGINE_LABELS[row.engine] ?? row.engine,
          sessions: Number(row.sessions) || 0,
          visitors: Number(row.visitors) || 0,
          bounce_rate: Math.round((Number(row.bounce_rate) || 0) * 1000) / 10,
          avg_duration_sec: Math.round((Number(row.avg_duration_sec) || 0) * 10) / 10,
          gross_cents: 0,
          charge_count: 0,
          paying_customers: 0,
        });
      }

      for (const row of revenueRows as unknown as Array<{
        engine: AiEngineKey;
        gross_cents: string | number;
        charge_count: number;
        paying_customers: number;
      }>) {
        const existing = engineMap.get(row.engine) ?? {
          engine: row.engine,
          label: AI_ENGINE_LABELS[row.engine] ?? row.engine,
          sessions: 0,
          visitors: 0,
          bounce_rate: 0,
          avg_duration_sec: 0,
          gross_cents: 0,
          charge_count: 0,
          paying_customers: 0,
        };
        existing.gross_cents = Number(row.gross_cents) || 0;
        existing.charge_count = Number(row.charge_count) || 0;
        existing.paying_customers = Number(row.paying_customers) || 0;
        engineMap.set(row.engine, existing);
      }

      const engines = [...engineMap.values()].sort(
        (a, b) => b.gross_cents - a.gross_cents || b.sessions - a.sessions,
      );
      const totalSessions = Number(
        (totalSessRows as unknown as Array<{ total_sessions: number }>)[0]?.total_sessions ?? 0,
      );
      const totalGrossCents = Number(
        (totalRevRows as unknown as Array<{ total_gross_cents: string | number }>)[0]
          ?.total_gross_cents ?? 0,
      );
      const aiSessions = engines.reduce((acc, e) => acc + e.sessions, 0);
      const aiGrossCents = engines.reduce((acc, e) => acc + e.gross_cents, 0);
      const aiCustomers = engines.reduce((acc, e) => acc + e.paying_customers, 0);
      const gscRow = (gscTotals as Array<{ clicks: number; impressions: number }>)[0] ?? {
        clicks: 0,
        impressions: 0,
      };

      return res.status(200).json({
        site_id: site.id,
        site_domain: site.domain,
        touch,
        window: { from: fromDate, to: toDate },
        totals: {
          ai_sessions: aiSessions,
          total_sessions: totalSessions,
          ai_session_share_pct:
            totalSessions > 0 ? Math.round((aiSessions / totalSessions) * 1000) / 10 : 0,
          ai_gross_cents: aiGrossCents,
          total_gross_cents: totalGrossCents,
          ai_revenue_share_pct:
            totalGrossCents > 0 ? Math.round((aiGrossCents / totalGrossCents) * 1000) / 10 : 0,
          ai_paying_customers: aiCustomers,
        },
        engines,
        top_landing_pages: landingRows,
        gsc_generative_ai: {
          is_web_breakdown: true,
          note: 'Google Search Console generativeAi totals are a subset of Web totals, never additive.',
          clicks: Number(gscRow.clicks) || 0,
          impressions: Number(gscRow.impressions) || 0,
          top_pages: gscPages,
        },
      });
    });
  },
  { requiredScope: { GET: 'read' } },
);

export const Route = createFileRoute('/api/sites/$id/geo/referrals')({
  server: { handlers: allMethods(routeHandler) },
});
