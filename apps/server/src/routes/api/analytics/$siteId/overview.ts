import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { db } from '@/lib/db';
import { shareLinkAllowsSection } from '@/lib/db/site-share-links';
import { sql } from 'drizzle-orm';
import { withAuth } from '@/lib/withAuth';
import { numifyRows, parseDateRange, previousPeriod, siteInOrg } from '@/lib/analytics';
import { parseAllowedOrigins } from '@/lib/origin';
import { cleanReferrerDomainExprSql } from '@/lib/referrer-filter';
import { percentChange } from '@/lib/metrics/comparison';
import { trendBucketSql, trendGranularity } from '@/lib/trend-granularity';
import { fetchGa4Overview, getSiteGa4Property } from '@/lib/gsc';

// Build a drizzle SQL fragment for session-level dimension filters.
// Returns a sql`` fragment that starts with " AND ..." or empty sql``.
// Uses the same cleaned referrer expression as the Sources breakdown so
// clicking "Direct" or any channel matches the summary table 1:1 even on
// historical sessions with self-domain or OAuth/payment bounce referrers.
function buildSessionFilterSql(
  query: any,
  alias = '',
  exclude?: string,
  cleanRefSql?: ReturnType<typeof cleanReferrerDomainExprSql>,
) {
  const pfx = alias ? `${alias}.` : '';
  const parts: any[] = [];

  if (query.channel && exclude !== 'channel') {
    const utmCol = sql.raw(`${pfx}utm_source`);
    const refExpr = cleanRefSql ?? sql.raw(`NULLIF(${pfx}referrer_domain, '')`);
    if (query.channel === 'Direct') {
      parts.push(sql`(${utmCol} IS NULL AND ${refExpr} IS NULL)`);
    } else {
      parts.push(sql`(COALESCE(${utmCol}, ${refExpr}) = ${query.channel})`);
    }
  }
  if (query.country && exclude !== 'country')
    parts.push(sql`${sql.raw(pfx + 'country')} = ${query.country}`);
  if (query.city && exclude !== 'city') parts.push(sql`${sql.raw(pfx + 'city')} = ${query.city}`);
  if (query.entry_page && exclude !== 'entry_page')
    parts.push(sql`${sql.raw(pfx + 'entry_page')} = ${query.entry_page}`);
  if (query.exit_page && exclude !== 'exit_page')
    parts.push(sql`${sql.raw(pfx + 'exit_page')} = ${query.exit_page}`);
  if (query.browser && exclude !== 'browser')
    parts.push(sql`${sql.raw(pfx + 'browser')} = ${query.browser}`);
  if (query.os && exclude !== 'os') parts.push(sql`${sql.raw(pfx + 'os')} = ${query.os}`);
  if (query.device && exclude !== 'device')
    parts.push(sql`${sql.raw(pfx + 'device_type')} = ${query.device}`);

  if (parts.length === 0) return sql``;
  // Join with AND
  return parts.reduce((acc, part) => sql`${acc} AND ${part}`, sql``);
}

const routeHandler = withAuth(async function handler(req: any, res: any) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { siteId } = req.query;
  const site = await siteInOrg(Number(siteId), req.org.orgId);
  if (!site) return res.status(404).json({ error: 'Site not found' });
  const publicSite = { id: site.id, name: site.name, domain: site.domain };
  const siteReferrerMeta = {
    domain: site.domain,
    allowedOrigins: parseAllowedOrigins(site.allowedOrigins),
  };
  const cleanSessionRefSql = cleanReferrerDomainExprSql(sql`referrer_domain`, siteReferrerMeta);
  const cleanAliasRefSql = cleanReferrerDomainExprSql(sql`s.referrer_domain`, siteReferrerMeta);

  const range = parseDateRange(req.query);
  const prev = previousPeriod(range);

  const sfSql = buildSessionFilterSql(req.query, '', undefined, cleanSessionRefSql);
  const sfAliasSql = buildSessionFilterSql(req.query, 's', undefined, cleanAliasRefSql);
  // Cross-filter semantics: a dimension's own breakdown ignores its own filter
  // (selecting "United States" must not collapse the country list to one row),
  // while every other filter still applies. Totals/trends keep full filters.
  const sfExcept = (key: string) => buildSessionFilterSql(req.query, '', key, cleanSessionRefSql);
  const usePageFilter = !!req.query.page;
  const hasAnyFilter =
    req.query.channel ||
    req.query.country ||
    req.query.city ||
    req.query.entry_page ||
    req.query.exit_page ||
    req.query.browser ||
    req.query.os ||
    req.query.device ||
    usePageFilter;

  // Page filter expressed as EXISTS to avoid fan-out on session aggregates.
  const pageExistsSql = usePageFilter
    ? sql`AND EXISTS (
          SELECT 1 FROM page_views pv
          WHERE pv.site_id = s.site_id AND pv.session_id = s.id AND pv.pathname = ${req.query.page}
        )`
    : sql``;

  // Pageviews come from pageview events, not from sessions.page_count: that
  // column also rises on custom events (see lib/metrics/definitions.ts,
  // `pageviews`). The Pages list below already counts page_views rows, so this
  // keeps the KPI, the trend and the list on one rule.
  //
  // The join to sessions is only there to apply session-dimension filters; the
  // unfiltered case reads page_views alone.
  const pageViewSourceSql = hasAnyFilter
    ? sql`page_views pv INNER JOIN sessions s ON s.site_id = pv.site_id AND s.id = pv.session_id`
    : sql`page_views pv`;

  async function countPageViews(fromDt: string | Date, toDt: string | Date) {
    const [row] = (await db.execute(sql`
      SELECT COUNT(*)::int AS total
      FROM ${pageViewSourceSql}
      WHERE pv.site_id = ${siteId} AND pv.timestamp BETWEEN ${fromDt} AND ${toDt}
      ${sfAliasSql}${pageExistsSql}
    `)) as any[];
    return Number(row?.total ?? 0);
  }

  // Totals always from sessions for accurate bounce/duration.
  const currentRows = await db.execute(sql`
    SELECT
      COUNT(DISTINCT s.visitor_id) AS total_visitors,
      COUNT(DISTINCT s.id) AS total_sessions,
      COALESCE(SUM(CASE WHEN s.is_bounce THEN 1 ELSE 0 END), 0) AS total_bounces,
      COALESCE(AVG(s.duration), 0) AS avg_duration
    FROM sessions s
    WHERE s.site_id = ${siteId} AND s.started_at BETWEEN ${range.fromDt} AND ${range.toDt}
    ${sfAliasSql}${pageExistsSql}
  `);
  const current: any = (currentRows as any[])[0] ?? {};

  const previousRows = await db.execute(sql`
    SELECT
      COUNT(DISTINCT s.visitor_id) AS total_visitors,
      COUNT(DISTINCT s.id) AS total_sessions,
      COALESCE(SUM(CASE WHEN s.is_bounce THEN 1 ELSE 0 END), 0) AS total_bounces,
      COALESCE(AVG(s.duration), 0) AS avg_duration
    FROM sessions s
    WHERE s.site_id = ${siteId} AND s.started_at BETWEEN ${prev.fromDt} AND ${prev.toDt}
    ${sfAliasSql}${pageExistsSql}
  `);
  const previous: any = (previousRows as any[])[0] ?? {};

  const currentPageViews = await countPageViews(range.fromDt, range.toDt);
  const previousPageViews = await countPageViews(prev.fromDt, prev.toDt);

  // Pageview buckets come from their own query rather than a join, so a bucket
  // holding pageviews but no session started in it (a session that began before
  // the range) is kept instead of dropped: the trend still sums to the totals.
  async function pageViewsByBucket(bucketSql: ReturnType<typeof sql>) {
    const rows = (await db.execute(sql`
      SELECT ${bucketSql} AS bucket, COUNT(*)::int AS page_views
      FROM ${pageViewSourceSql}
      WHERE pv.site_id = ${siteId} AND pv.timestamp BETWEEN ${range.fromDt} AND ${range.toDt}
      ${sfAliasSql}${pageExistsSql}
      GROUP BY bucket
    `)) as any[];
    return new Map(rows.map((row) => [String(row.bucket), Number(row.page_views ?? 0)]));
  }

  function mergePageViews(rows: any[], buckets: Map<string, number>) {
    const merged = rows.map((row) => ({
      ...row,
      page_views: buckets.get(String(row.date)) ?? 0,
    }));
    const present = new Set(merged.map((row) => String(row.date)));
    for (const [bucket, count] of buckets) {
      if (present.has(bucket)) continue;
      merged.push({ date: bucket, visitors: 0, sessions: 0, page_views: count });
    }
    return merged.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  }

  const bounceRate =
    Number(current.total_sessions) > 0
      ? ((Number(current.total_bounces) / Number(current.total_sessions)) * 100).toFixed(1)
      : '0';
  const prevBounceRate =
    Number(previous.total_sessions) > 0
      ? ((Number(previous.total_bounces) / Number(previous.total_sessions)) * 100).toFixed(1)
      : '0';

  // Time series
  let timeSeries: any[];
  const granularity = trendGranularity(range);
  const sessionBucketSql = trendBucketSql(sql`s.started_at`, granularity);
  if (req.query.period === '24h') {
    const sessionRows = (await db.execute(sql`
      SELECT to_char(s.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:00') AS date,
             COUNT(DISTINCT s.id) AS sessions,
             COUNT(DISTINCT s.visitor_id) AS visitors
      FROM sessions s
      WHERE s.site_id = ${siteId} AND s.started_at BETWEEN ${range.fromDt} AND ${range.toDt}
      ${sfAliasSql}${pageExistsSql}
      GROUP BY date ORDER BY date ASC
    `)) as any[];
    timeSeries = mergePageViews(
      sessionRows,
      await pageViewsByBucket(sql`to_char(pv.timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:00')`),
    );
  } else if (hasAnyFilter || granularity !== 'day') {
    // Week/month buckets always aggregate sessions: daily unique visitors must
    // never be summed into a larger bucket, so COUNT(DISTINCT) per bucket.
    const sessionRows = (await db.execute(sql`
      SELECT ${sessionBucketSql} AS date,
             COUNT(DISTINCT s.visitor_id) AS visitors,
             COUNT(DISTINCT s.id) AS sessions
      FROM sessions s
      WHERE s.site_id = ${siteId} AND s.started_at BETWEEN ${range.fromDt} AND ${range.toDt}
      ${sfAliasSql}${pageExistsSql}
      GROUP BY date ORDER BY date ASC
    `)) as any[];
    timeSeries = mergePageViews(
      sessionRows,
      await pageViewsByBucket(trendBucketSql(sql`pv.timestamp`, granularity)),
    );
  } else {
    timeSeries = (await db.execute(sql`
      SELECT date, visitors, sessions, page_views
      FROM daily_stats
      WHERE site_id = ${siteId} AND date BETWEEN ${range.from} AND ${range.to}
      ORDER BY date ASC
    `)) as any[];
  }

  // --- Sources ---
  const sources = (await db.execute(sql`
    SELECT COALESCE(utm_source, ${cleanSessionRefSql}, 'Direct') AS name,
      COUNT(*) AS sessions,
      COUNT(DISTINCT visitor_id) AS visitors,
      ROUND(AVG(CASE WHEN is_bounce THEN 1.0 ELSE 0.0 END) * 100, 1) AS bounce_rate
    FROM sessions
    WHERE site_id = ${siteId} AND started_at BETWEEN ${range.fromDt} AND ${range.toDt}
    ${sfExcept('channel')}
    GROUP BY name ORDER BY sessions DESC LIMIT 20
  `)) as any[];

  // --- Pages ---
  let pages: any[];

  if (
    req.query.channel ||
    req.query.country ||
    req.query.city ||
    req.query.entry_page ||
    req.query.exit_page ||
    req.query.browser ||
    req.query.os ||
    req.query.device
  ) {
    pages = (await db.execute(sql`
      SELECT pv.pathname AS name, COUNT(*) AS views,
        COUNT(DISTINCT pv.visitor_id) AS visitors
      FROM page_views pv
      INNER JOIN sessions s ON s.site_id = pv.site_id AND s.id = pv.session_id
      WHERE pv.site_id = ${siteId} AND pv.timestamp BETWEEN ${range.fromDt} AND ${range.toDt}
      ${sfAliasSql}
      GROUP BY pv.pathname ORDER BY views DESC LIMIT 20
    `)) as any[];
  } else {
    pages = (await db.execute(sql`
      SELECT pathname AS name, COUNT(*) AS views,
        COUNT(DISTINCT visitor_id) AS visitors
      FROM page_views
      WHERE site_id = ${siteId} AND timestamp BETWEEN ${range.fromDt} AND ${range.toDt}
      GROUP BY pathname ORDER BY views DESC LIMIT 20
    `)) as any[];
  }

  const entryPages = (await db.execute(sql`
    SELECT entry_page AS name, COUNT(*) AS sessions,
      ROUND(AVG(CASE WHEN is_bounce THEN 1.0 ELSE 0.0 END) * 100, 1) AS bounce_rate
    FROM sessions
    WHERE site_id = ${siteId} AND started_at BETWEEN ${range.fromDt} AND ${range.toDt}
    ${sfExcept('entry_page')}
    GROUP BY entry_page ORDER BY sessions DESC LIMIT 10
  `)) as any[];

  const exitPages = (await db.execute(sql`
    SELECT exit_page AS name, COUNT(*) AS sessions
    FROM sessions
    WHERE site_id = ${siteId} AND started_at BETWEEN ${range.fromDt} AND ${range.toDt}
    ${sfExcept('exit_page')}
    GROUP BY exit_page ORDER BY sessions DESC LIMIT 10
  `)) as any[];

  // --- Geography ---
  const countries = (await db.execute(sql`
    SELECT country AS name, COUNT(*) AS count
    FROM sessions
    WHERE site_id = ${siteId} AND started_at BETWEEN ${range.fromDt} AND ${range.toDt}
      AND country IS NOT NULL AND country != ''
    ${sfExcept('country')}
    GROUP BY country ORDER BY count DESC LIMIT 20
  `)) as any[];

  const cities = (await db.execute(sql`
    SELECT city AS name, COUNT(*) AS count
    FROM sessions
    WHERE site_id = ${siteId} AND started_at BETWEEN ${range.fromDt} AND ${range.toDt}
      AND city IS NOT NULL AND city != ''
    ${sfExcept('city')}
    GROUP BY city ORDER BY count DESC LIMIT 20
  `)) as any[];

  // --- Tech ---
  const browsers = (await db.execute(sql`
    SELECT browser AS name, COUNT(*) AS count
    FROM sessions
    WHERE site_id = ${siteId} AND started_at BETWEEN ${range.fromDt} AND ${range.toDt}
      AND browser IS NOT NULL AND browser != ''
    ${sfExcept('browser')}
    GROUP BY browser ORDER BY count DESC LIMIT 10
  `)) as any[];

  const osRows = (await db.execute(sql`
    SELECT os AS name, COUNT(*) AS count
    FROM sessions
    WHERE site_id = ${siteId} AND started_at BETWEEN ${range.fromDt} AND ${range.toDt}
      AND os IS NOT NULL AND os != ''
    ${sfExcept('os')}
    GROUP BY os ORDER BY count DESC LIMIT 10
  `)) as any[];

  const devices = (await db.execute(sql`
    SELECT device_type AS name, COUNT(*) AS count
    FROM sessions
    WHERE site_id = ${siteId} AND started_at BETWEEN ${range.fromDt} AND ${range.toDt}
      AND device_type IS NOT NULL AND device_type != ''
    ${sfExcept('device')}
    GROUP BY device_type ORDER BY count DESC LIMIT 10
  `)) as any[];

  const includeRevenue = shareLinkAllowsSection(req.shareLink, 'revenue');

  // --- Conversions ---
  // Attribution follows the customer's first_session_id.
  const convWhereSql = sql`
    WHERE ch.site_id = ${siteId} AND ch.status = 'succeeded'
      AND ch.captured_at BETWEEN ${range.fromDt} AND ${range.toDt}
    ${sfAliasSql}
  `;

  const convTotalsRows = await db.execute(sql`
    SELECT
      COUNT(*) AS total_conversions,
      ${includeRevenue ? sql`COALESCE(SUM(ch.amount_cents), 0)` : sql`0`} AS total_revenue,
      ${includeRevenue ? sql`COALESCE(AVG(ch.amount_cents), 0)` : sql`0`} AS avg_value
    FROM stripe_charges ch
    LEFT JOIN stripe_customers sc
      ON sc.site_id = ch.site_id AND sc.stripe_customer_id = ch.stripe_customer_id
    LEFT JOIN sessions s
      ON s.site_id = sc.site_id AND s.id = sc.first_session_id
    ${convWhereSql}
  `);
  const convTotals: any = (convTotalsRows as any[])[0] ?? {};

  const convBySource = (await db.execute(sql`
    SELECT COALESCE(s.utm_source, ${cleanAliasRefSql}, sc.first_utm_source, 'Direct') AS name,
      COUNT(*) AS conversions,
      ${includeRevenue ? sql`COALESCE(SUM(ch.amount_cents), 0)` : sql`0`} AS revenue
    FROM stripe_charges ch
    LEFT JOIN stripe_customers sc
      ON sc.site_id = ch.site_id AND sc.stripe_customer_id = ch.stripe_customer_id
    LEFT JOIN sessions s
      ON s.site_id = sc.site_id AND s.id = sc.first_session_id
    ${convWhereSql}
    GROUP BY name
    ORDER BY ${includeRevenue ? sql`conversions DESC, revenue DESC` : sql`conversions DESC, name ASC`}
    LIMIT 10
  `)) as any[];

  const convTimeSeries = (await db.execute(sql`
    SELECT ${trendBucketSql(sql`ch.captured_at`, granularity)} AS date,
      COUNT(*) AS conversions,
      ${includeRevenue ? sql`COALESCE(SUM(ch.amount_cents), 0)` : sql`0`} AS revenue
    FROM stripe_charges ch
    LEFT JOIN stripe_customers sc
      ON sc.site_id = ch.site_id AND sc.stripe_customer_id = ch.stripe_customer_id
    LEFT JOIN sessions s
      ON s.site_id = sc.site_id AND s.id = sc.first_session_id
    ${convWhereSql}
    GROUP BY date ORDER BY date ASC
  `)) as any[];

  const normalizedConvBySource = numifyRows(convBySource, ['conversions', 'revenue']).map(
    (row: any) => ({
      ...row,
      revenue: includeRevenue ? row.revenue : 0,
    }),
  );
  const normalizedConvTimeSeries = numifyRows(convTimeSeries, ['conversions', 'revenue']).map(
    (row: any) => ({
      ...row,
      revenue: includeRevenue ? row.revenue : 0,
    }),
  );

  const convRate =
    Number(current.total_sessions) > 0
      ? ((Number(convTotals.total_conversions) / Number(current.total_sessions)) * 100).toFixed(2)
      : '0';

  // --- Outbound / Partner Shop Referrals ---
  const referralSourceSql = hasAnyFilter
    ? sql`events e INNER JOIN sessions s ON s.site_id = e.site_id AND s.id = e.session_id`
    : sql`events e`;
  const referralWhereSql = sql`
    WHERE e.site_id = ${siteId}
      AND e.name IN ('partner_click', 'outbound_click', 'shop_click')
      AND e.timestamp BETWEEN ${range.fromDt} AND ${range.toDt}
    ${sfAliasSql}${pageExistsSql}
  `;

  const referralTotalsRows = await db.execute(sql`
    SELECT
      COUNT(*)::int AS total_clicks,
      COUNT(DISTINCT e.visitor_id)::int AS total_visitors,
      COUNT(DISTINCT e.session_id)::int AS total_sessions
    FROM ${referralSourceSql}
    ${referralWhereSql}
  `);
  const referralTotals: any = (referralTotalsRows as any[])[0] ?? {};

  const referralByTargetRows = (await db.execute(sql`
    SELECT
      COALESCE(
        NULLIF(TRIM(e.props->>'product'), ''),
        NULLIF(TRIM(e.props->>'destination'), ''),
        NULLIF(TRIM(e.props->>'href'), ''),
        e.name
      ) AS name,
      COUNT(*)::int AS clicks,
      COUNT(DISTINCT e.visitor_id)::int AS visitors
    FROM ${referralSourceSql}
    ${referralWhereSql}
    GROUP BY 1
    ORDER BY clicks DESC, visitors DESC
    LIMIT 10
  `)) as any[];

  const referralByPlacementRows = (await db.execute(sql`
    SELECT
      COALESCE(
        NULLIF(TRIM(e.props->>'placement'), ''),
        NULLIF(TRIM(e.pathname), ''),
        'Direct'
      ) AS name,
      COUNT(*)::int AS clicks,
      COUNT(DISTINCT e.visitor_id)::int AS visitors
    FROM ${referralSourceSql}
    ${referralWhereSql}
    GROUP BY 1
    ORDER BY clicks DESC, visitors DESC
    LIMIT 10
  `)) as any[];

  const referralBucketExpr =
    req.query.period === '24h'
      ? sql`to_char(e.timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:00')`
      : trendBucketSql(sql`e.timestamp`, granularity);

  const referralTimeSeriesRows = (await db.execute(sql`
    SELECT
      ${referralBucketExpr} AS date,
      COUNT(*)::int AS clicks,
      COUNT(DISTINCT e.visitor_id)::int AS visitors
    FROM ${referralSourceSql}
    ${referralWhereSql}
    GROUP BY 1
    ORDER BY date ASC
  `)) as any[];

  const referralClicks = Number(referralTotals.total_clicks ?? 0);
  const referralVisitors = Number(referralTotals.total_visitors ?? 0);
  const referralSessions = Number(referralTotals.total_sessions ?? 0);
  const referralClickRate =
    Number(current.total_visitors) > 0
      ? Number(((referralVisitors / Number(current.total_visitors)) * 100).toFixed(2))
      : 0;

  const referralsPayload = {
    totals: {
      clicks: referralClicks,
      visitors: referralVisitors,
      sessions: referralSessions,
      clickRate: referralClickRate,
    },
    byTarget: numifyRows(referralByTargetRows, ['clicks', 'visitors']),
    byPlacement: numifyRows(referralByPlacementRows, ['clicks', 'visitors']),
    timeSeries: numifyRows(referralTimeSeriesRows, ['clicks', 'visitors']),
  };

  // Rounds to the one decimal the response has always carried; the value itself,
  // including the "no comparable previous period" case, comes from percentChange.
  function pctChange(curr: number | string, prev: number | string): number | null {
    const change = percentChange(Number(curr), Number(prev));
    return change === null ? null : Number(change.toFixed(1));
  }

  const requestedSource =
    req.query.source === 'ga4' ? 'ga4' : req.query.source === 'tracker' ? 'tracker' : 'auto';

  if (requestedSource === 'ga4' && hasAnyFilter) {
    return res.status(400).json({
      error: {
        code: 'invalid_query',
        message: 'Dimension filters are not supported for GA4 overview queries.',
      },
    });
  }

  const ga4Binding = await getSiteGa4Property(Number(siteId));
  const ga4Configured = Boolean(ga4Binding?.propertyId);

  if (
    requestedSource === 'ga4' ||
    (requestedSource === 'auto' && Number(current.total_sessions) === 0 && !hasAnyFilter)
  ) {
    if (requestedSource === 'ga4' && !ga4Configured) {
      return res.status(200).json({
        site: publicSite,
        source: 'ga4',
        ga4Configured: false,
        granularity: 'day',
        current: { visitors: 0, sessions: 0, pageViews: 0, bounceRate: 0, avgDuration: 0 },
        changes: {
          visitors: null,
          sessions: null,
          pageViews: null,
          bounceRate: null,
          avgDuration: null,
        },
        timeSeries: [],
        sources: [],
        pages: [],
        entryPages: [],
        exitPages: [],
        countries: [],
        cities: [],
        browsers: [],
        os: [],
        devices: [],
        conversions: {
          totals: { conversions: 0, revenue: 0, avgValue: 0, conversionRate: 0 },
          bySource: [],
          timeSeries: [],
        },
        referrals: {
          totals: { clicks: 0, visitors: 0, sessions: 0, clickRate: 0 },
          byTarget: [],
          byPlacement: [],
          timeSeries: [],
        },
      });
    }
    const ga4 = ga4Configured ? await fetchGa4Overview(Number(siteId), range.from, range.to) : null;
    if (ga4 && (requestedSource === 'ga4' || ga4.kpis.sessions > 0)) {
      return res.status(200).json({
        site: publicSite,
        source: 'ga4',
        ga4Configured: true,
        granularity: 'day',
        current: {
          visitors: ga4.kpis.unique_visitors,
          sessions: ga4.kpis.sessions,
          pageViews: ga4.kpis.page_views,
          bounceRate: Number((ga4.kpis.bounce_rate * 100).toFixed(1)),
          avgDuration: ga4.kpis.avg_duration_sec,
        },
        changes: {
          visitors: null,
          sessions: null,
          pageViews: null,
          bounceRate: null,
          avgDuration: null,
        },
        timeSeries: ga4.timeSeries.map((r) => ({
          date: r.bucket,
          visitors: r.unique_visitors,
          sessions: r.sessions,
          page_views: r.page_views,
        })),
        sources: ga4.channels.map((c) => ({
          name: c.channel,
          sessions: c.sessions,
          visitors: c.visitors,
          bounce_rate: 0,
        })),
        pages: ga4.pages.map((p) => ({
          name: p.pathname,
          views: p.views,
          visitors: p.visitors,
        })),
        entryPages: [],
        exitPages: [],
        countries: ga4.countries.map((c) => ({
          name: c.country,
          count: c.visitors,
        })),
        cities: [],
        browsers: [],
        os: [],
        devices: [],
        conversions: {
          totals: {
            conversions: ga4.kpis.conversions,
            revenue: includeRevenue ? Number(convTotals.total_revenue) : 0,
            avgValue: includeRevenue ? Math.round(Number(convTotals.avg_value)) : 0,
            conversionRate: Number((ga4.kpis.conversion_rate * 100).toFixed(2)),
          },
          bySource: normalizedConvBySource,
          timeSeries: normalizedConvTimeSeries,
        },
        referrals: referralsPayload,
      });
    }
    if (requestedSource === 'ga4') {
      return res.status(502).json({
        error: {
          code: 'provider_unavailable',
          message: 'Google Analytics 4 is currently unavailable or needs reconnection.',
        },
      });
    }
  }

  res.status(200).json({
    site: publicSite,
    source: 'tracker',
    ga4Configured,
    granularity: req.query.period === '24h' ? 'hour' : granularity,
    current: {
      visitors: Number(current.total_visitors),
      sessions: Number(current.total_sessions),
      pageViews: currentPageViews,
      bounceRate: parseFloat(bounceRate),
      avgDuration: Math.round(Number(current.avg_duration)),
    },
    changes: {
      visitors: pctChange(current.total_visitors, previous.total_visitors),
      sessions: pctChange(current.total_sessions, previous.total_sessions),
      pageViews: pctChange(currentPageViews, previousPageViews),
      bounceRate: pctChange(bounceRate, prevBounceRate),
      avgDuration: pctChange(current.avg_duration, previous.avg_duration),
    },
    // Raw db.execute() rows: bigint/numeric columns arrive as strings — coerce
    // so frontend reduce()/share math (AnalyticsPanel percentages) works.
    timeSeries: numifyRows(timeSeries, ['visitors', 'sessions', 'page_views']),
    sources: numifyRows(sources, ['sessions', 'visitors', 'bounce_rate']),
    pages: numifyRows(pages, ['views', 'visitors']),
    entryPages: numifyRows(entryPages, ['sessions', 'bounce_rate']),
    exitPages: numifyRows(exitPages, ['sessions']),
    countries: numifyRows(countries, ['count']),
    cities: numifyRows(cities, ['count']),
    browsers: numifyRows(browsers, ['count']),
    os: numifyRows(osRows, ['count']),
    devices: numifyRows(devices, ['count']),
    conversions: {
      totals: {
        conversions: Number(convTotals.total_conversions),
        revenue: includeRevenue ? Number(convTotals.total_revenue) : 0,
        avgValue: includeRevenue ? Math.round(Number(convTotals.avg_value)) : 0,
        conversionRate: parseFloat(convRate),
      },
      bySource: normalizedConvBySource,
      timeSeries: normalizedConvTimeSeries,
    },
    referrals: referralsPayload,
  });
});

export const Route = createFileRoute('/api/analytics/$siteId/overview')({
  server: { handlers: allMethods(routeHandler) },
});
