import { createFileRoute } from '@tanstack/react-router';
import { and, count, eq, gte, lte, sql } from 'drizzle-orm';
import { siteAiCrawlerDaily, siteGeoCitationGaps, siteGeoPrompts, sites } from '@/db/schema';
import { buildAiMatchConditionSql } from '@/lib/ai-referrers';
import { parseDateRange } from '@/lib/analytics';
import { systemDb, withTenant } from '@/lib/db/tenant';
import { getLatestReadinessCheck, getRollingVisibilitySummary } from '@/lib/geo/service';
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
      const aiSessionCond = buildAiMatchConditionSql(sql`s.referrer_domain`, sql`s.utm_source`);
      const aiCustomerCond = buildAiMatchConditionSql(
        sql`sc.first_referrer_domain`,
        sql`sc.first_utm_source`,
      );
      const scopeCh = stripeOwnershipScopeCondition(sql`${siteId}`, 'ch', { table: 'charges' });

      const [
        sessRows,
        revRows,
        gscAiRows,
        crawlerRows,
        readiness,
        visibility,
        promptCountRows,
        openGapRows,
      ] = await Promise.all([
        systemDb.execute(sql`
          SELECT
            COUNT(*)::int AS ai_sessions,
            COUNT(DISTINCT s.visitor_id)::int AS ai_visitors
          FROM sessions s
          WHERE s.site_id = ${siteId}
            AND s.started_at BETWEEN ${range.fromDt} AND ${range.toDt}
            AND ${aiSessionCond}
        `),
        systemDb.execute(sql`
          SELECT
            COALESCE(SUM(ch.amount_cents) FILTER (WHERE ${aiCustomerCond}), 0)::bigint AS ai_gross_cents,
            COALESCE(SUM(ch.amount_cents), 0)::bigint AS total_gross_cents,
            COUNT(DISTINCT ch.stripe_customer_id) FILTER (WHERE ${aiCustomerCond})::int AS ai_paying_customers
          FROM stripe_charges ch
          LEFT JOIN stripe_customers sc
            ON sc.site_id = ch.site_id AND sc.stripe_customer_id = ch.stripe_customer_id
          WHERE ch.site_id = ${siteId}
            AND ch.status = 'succeeded'
            AND ch.captured_at BETWEEN ${range.fromDt} AND ${range.toDt}${scopeCh}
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
          .select({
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
          .catch(() => []),
        getLatestReadinessCheck(tdb.orgId, siteId).catch(() => null),
        getRollingVisibilitySummary(tdb.orgId, siteId, 28).catch(() => null),
        systemDb
          .select({ n: count() })
          .from(siteGeoPrompts)
          .where(
            and(
              eq(siteGeoPrompts.orgId, tdb.orgId),
              eq(siteGeoPrompts.siteId, siteId),
              eq(siteGeoPrompts.isActive, true),
            ),
          )
          .catch(() => [{ n: 0 }]),
        systemDb
          .select({ n: count() })
          .from(siteGeoCitationGaps)
          .where(
            and(
              eq(siteGeoCitationGaps.orgId, tdb.orgId),
              eq(siteGeoCitationGaps.siteId, siteId),
              eq(siteGeoCitationGaps.status, 'open'),
            ),
          )
          .catch(() => [{ n: 0 }]),
      ]);

      const sRow = (
        sessRows as unknown as Array<{ ai_sessions: number; ai_visitors: number }>
      )[0] ?? {
        ai_sessions: 0,
        ai_visitors: 0,
      };
      const rRow = (
        revRows as unknown as Array<{
          ai_gross_cents: string | number;
          total_gross_cents: string | number;
          ai_paying_customers: number;
        }>
      )[0] ?? { ai_gross_cents: 0, total_gross_cents: 0, ai_paying_customers: 0 };
      const gRow = (gscAiRows as Array<{ clicks: number; impressions: number }>)[0] ?? {
        clicks: 0,
        impressions: 0,
      };
      const cRow = crawlerRows[0] ?? { requests: 0, status2xx: 0, status4xx: 0 };

      const aiGross = Number(rRow.ai_gross_cents) || 0;
      const totalGross = Number(rRow.total_gross_cents) || 0;

      return res.status(200).json({
        site_id: site.id,
        site_domain: site.domain,
        window: { from: fromDate, to: toDate },
        referrals: {
          ai_sessions: Number(sRow.ai_sessions) || 0,
          ai_visitors: Number(sRow.ai_visitors) || 0,
          ai_gross_cents: aiGross,
          total_gross_cents: totalGross,
          ai_revenue_share_pct: totalGross > 0 ? Math.round((aiGross / totalGross) * 1000) / 10 : 0,
          ai_paying_customers: Number(rRow.ai_paying_customers) || 0,
        },
        gsc_generative_ai: {
          clicks: Number(gRow.clicks) || 0,
          impressions: Number(gRow.impressions) || 0,
          is_web_breakdown: true,
        },
        crawlers: {
          requests: Number(cRow.requests) || 0,
          status_2xx: Number(cRow.status2xx) || 0,
          status_4xx: Number(cRow.status4xx) || 0,
          readiness_status: readiness?.summaryStatus ?? null,
          readiness_checked_date: readiness?.checkedDate ?? null,
          waf_mismatch_bots: readiness?.wafMismatchBotsJson ?? [],
          llms_txt_valid: readiness?.llmsTxtValid ?? null,
        },
        visibility,
        prompts_active: Number(promptCountRows[0]?.n ?? 0),
        open_citation_gaps: Number(openGapRows[0]?.n ?? 0),
      });
    });
  },
  { requiredScope: { GET: 'read' } },
);

export const Route = createFileRoute('/api/sites/$id/geo/overview')({
  server: { handlers: allMethods(routeHandler) },
});
