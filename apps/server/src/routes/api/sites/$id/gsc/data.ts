import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { db } from '@/lib/db';
import { sites } from '@/db/schema';
import { eq, sql } from 'drizzle-orm';
import {
  getSiteLink,
  getSiteConnection,
  getSiteManagementConnection,
  getWorkspaceConnection,
  getWorkspaceConnectionById,
} from '@/lib/gsc';
import { resolveGscDateRange } from '@/lib/gsc-date-range';
import { alpha3ToAlpha2 } from '@/lib/iso-countries';
import { numifyRows } from '@/lib/analytics';
import { evaluateEvidenceEligibility, evidenceFreshness } from '@/lib/evidence-eligibility';
import { buildGenerativeAiSummary } from '@/lib/gsc-generative-ai';

function missingMeasurementEligibility() {
  const eligibility = evaluateEvidenceEligibility([], 'organic_clicks');
  return {
    ...eligibility,
    freshness: 'missing' as const,
    dataThrough: null,
    lastSyncAt: null,
  };
}

// Branded heuristic: a query is "branded" if it contains the site name or
// the domain root (without TLD). Lowercased, alphanumerics only — covers
// "Acme", "acme app", "acme.com sign in" etc.
function brandTokens(site: { name?: string; domain?: string }): string[] {
  const tokens = new Set<string>();
  if (site.name) {
    const t = site.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
    if (t.length >= 3) tokens.add(t);
  }
  if (site.domain) {
    const root = site.domain
      .toLowerCase()
      .split('.')
      .slice(0, -1)
      .join(' ')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
    if (root.length >= 3) tokens.add(root);
  }
  return [...tokens];
}

function isBranded(query: string, tokens: string[]): boolean {
  if (!tokens.length) return false;
  const q = query.toLowerCase();
  return tokens.some((t) => q.includes(t));
}

const POSITION_BUCKETS: Array<{ key: string; label: string; min: number; max: number }> = [
  { key: '1-3', label: 'Top 3', min: 0, max: 3.5 },
  { key: '4-10', label: '4–10', min: 3.5, max: 10.5 },
  { key: '11-20', label: 'Page 2', min: 10.5, max: 20.5 },
  { key: '21-50', label: '21–50', min: 20.5, max: 50.5 },
  { key: '51+', label: '51+', min: 50.5, max: Infinity },
];

const routeHandler = withAuth(async function handler(req, res) {
  const id = Number(req.query.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid site id' });
  const range = resolveGscDateRange(req.query);

  const [siteRow] = await db
    .select({ id: sites.id, name: sites.name, domain: sites.domain, orgId: sites.orgId })
    .from(sites)
    .where(eq(sites.id, id));
  if (!siteRow) return res.status(404).json({ error: 'Site not found' });
  const site = { id: siteRow.id, name: siteRow.name, domain: siteRow.domain };

  const link = await getSiteLink(id);
  let userConn = await getSiteConnection(id);
  if (!userConn && link?.workspaceConnectionId != null && link.orgId === siteRow.orgId) {
    const workspaceConn = await getWorkspaceConnectionById(
      siteRow.orgId,
      link.workspaceConnectionId,
    );
    if (
      workspaceConn &&
      workspaceConn.id === link.workspaceConnectionId &&
      workspaceConn.status === 'reconnect_required'
    ) {
      userConn = {
        refreshToken: '',
        googleEmail: workspaceConn.googleEmail,
        source: 'workspace',
        connectionId: workspaceConn.id,
        connectionUid: workspaceConn.connectionUid,
        status: workspaceConn.status,
        healthStatus: workspaceConn.lastHealthStatus,
      };
    }
  }

  const isShared = Boolean((req as any).shareLink);

  if (!userConn) {
    // This is status metadata only. A Workspace grant is surfaced so an
    // owner/admin can reach the property selector, but no provider read is
    // attempted and no runtime analytics path inherits the grant without a
    // link.
    let managementConn = await getSiteManagementConnection(id);
    if (!managementConn) {
      const workspaceConn =
        link?.workspaceConnectionId != null
          ? await getWorkspaceConnectionById(siteRow.orgId, link.workspaceConnectionId)
          : await getWorkspaceConnection(siteRow.orgId);
      if (workspaceConn?.status === 'reconnect_required') {
        managementConn = {
          refreshToken: '',
          googleEmail: workspaceConn.googleEmail,
          source: 'workspace',
          connectionId: workspaceConn.id,
          connectionUid: workspaceConn.connectionUid,
          status: workspaceConn.status,
          healthStatus: workspaceConn.lastHealthStatus,
        };
      }
    }
    if (!managementConn)
      return res.status(200).json({
        site,
        googleConnected: false,
        linked: false,
        measurementEligibility: missingMeasurementEligibility(),
      });
    return res.status(200).json({
      site,
      googleConnected: true,
      googleEmail: isShared ? null : managementConn.googleEmail,
      connectionUid: isShared ? null : managementConn.connectionUid,
      connectionSource: isShared ? undefined : managementConn.source,
      connectionStatus: managementConn.status ?? 'active',
      connectionHealth: managementConn.healthStatus ?? null,
      linked: false,
      measurementEligibility: missingMeasurementEligibility(),
      ...(link
        ? {
            link: {
              property: link.gscProperty,
              status: link.status,
              lastSyncAt: link.lastSyncAt,
              lastError: isShared ? null : link.lastError,
            },
          }
        : {}),
    });
  }
  const connectionMeta = {
    googleEmail: isShared ? null : userConn.googleEmail,
    connectionUid: isShared ? null : userConn.connectionUid,
    connectionSource: isShared ? undefined : userConn.source,
    connectionStatus: userConn.status ?? 'active',
    connectionHealth: userConn.healthStatus ?? null,
  };
  if (!link || link.status === 'disabled') {
    return res.status(200).json({
      site,
      googleConnected: true,
      ...connectionMeta,
      linked: false,
      measurementEligibility: missingMeasurementEligibility(),
      ...(link
        ? {
            link: {
              property: link.gscProperty,
              status: link.status,
              lastSyncAt: link.lastSyncAt,
              lastError: isShared ? null : link.lastError,
            },
          }
        : {}),
    });
  }

  // ── Totals: current + previous, weighted CTR/position (from gsc_daily_totals — most accurate) ──
  const totalsRows = await db.execute(sql`
    SELECT
      SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN clicks ELSE 0 END) AS clicks,
      SUM(CASE WHEN date >= ${range.previousFrom} AND date < ${range.previousToExclusive} THEN clicks ELSE 0 END) AS clicks_prev,
      SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN impressions ELSE 0 END) AS impressions,
      SUM(CASE WHEN date >= ${range.previousFrom} AND date < ${range.previousToExclusive} THEN impressions ELSE 0 END) AS impressions_prev,
      SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN position * impressions ELSE 0 END) AS pos_num,
      SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN impressions ELSE 0 END) AS pos_den,
      SUM(CASE WHEN date >= ${range.previousFrom} AND date < ${range.previousToExclusive} THEN position * impressions ELSE 0 END) AS pos_num_prev,
      SUM(CASE WHEN date >= ${range.previousFrom} AND date < ${range.previousToExclusive} THEN impressions ELSE 0 END) AS pos_den_prev,
      MAX(date) AS data_through
    FROM gsc_daily_totals WHERE site_id = ${id}
  `);
  const totalsRow = (totalsRows[0] || {}) as Record<string, unknown>;
  const totalClicks = Number(totalsRow.clicks) || 0;
  const totalClicksPrev = Number(totalsRow.clicks_prev) || 0;
  const totalImpressions = Number(totalsRow.impressions) || 0;
  const totalImpressionsPrev = Number(totalsRow.impressions_prev) || 0;
  const totalPosNum = Number(totalsRow.pos_num) || 0;
  const totalPosDen = Number(totalsRow.pos_den) || 0;
  const totalPosNumPrev = Number(totalsRow.pos_num_prev) || 0;
  const totalPosDenPrev = Number(totalsRow.pos_den_prev) || 0;

  const totals = {
    clicks: totalClicks,
    clicks_prev: totalClicksPrev,
    impressions: totalImpressions,
    impressions_prev: totalImpressionsPrev,
    avg_position: totalPosDen > 0 ? totalPosNum / totalPosDen : 0,
    avg_position_prev: totalPosDenPrev > 0 ? totalPosNumPrev / totalPosDenPrev : 0,
    avg_ctr: totalImpressions > 0 ? totalClicks / totalImpressions : 0,
    avg_ctr_prev: totalImpressionsPrev > 0 ? totalClicksPrev / totalImpressionsPrev : 0,
  };
  const dataThrough = typeof totalsRow.data_through === 'string' ? totalsRow.data_through : null;
  const freshness = evidenceFreshness({
    kind: 'search_performance',
    dataThrough,
    generatedAt: new Date(),
  });
  const eligibilityBase = {
    rows: [
      {
        current: { impressions: totals.impressions },
        previous: { impressions: totals.impressions_prev },
      },
    ],
  };
  const measurementEligibility = {
    ...evaluateEvidenceEligibility(
      [
        {
          kind: 'search_performance',
          freshness,
          rowCount: totals.impressions > 0 || totals.impressions_prev > 0 ? 1 : 0,
          generatedAt: new Date(),
          snapshotJson: eligibilityBase,
        },
      ],
      'organic_clicks',
    ),
    freshness,
    dataThrough,
    lastSyncAt: link.lastSyncAt ? new Date(link.lastSyncAt).toISOString() : null,
  };

  // ── Time series for current and previous windows (from totals — accurate, includes anonymized) ──
  const [timeSeries, previousTimeSeries] = await Promise.all([
    db.execute(sql`
      SELECT
        date,
        clicks,
        impressions,
        CASE WHEN impressions > 0 THEN clicks * 1.0 / impressions ELSE 0 END AS ctr,
        position
      FROM gsc_daily_totals
      WHERE site_id = ${id} AND date >= ${range.from} AND date < ${range.toExclusive}
      ORDER BY date ASC
    `),
    db.execute(sql`
      SELECT
        date,
        clicks,
        impressions,
        CASE WHEN impressions > 0 THEN clicks * 1.0 / impressions ELSE 0 END AS ctr,
        position
      FROM gsc_daily_totals
      WHERE site_id = ${id} AND date >= ${range.previousFrom} AND date < ${range.previousToExclusive}
      ORDER BY date ASC
    `),
  ]);

  // ── Top pages (current period + previous-period deltas) — from page-only fetch, includes impression-only pages ──
  const topPagesRaw = await db.execute(sql`
    SELECT page,
      SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN clicks ELSE 0 END) AS clicks,
      SUM(CASE WHEN date >= ${range.previousFrom} AND date < ${range.previousToExclusive} THEN clicks ELSE 0 END) AS clicks_prev,
      SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN impressions ELSE 0 END) AS impressions,
      SUM(CASE WHEN date >= ${range.previousFrom} AND date < ${range.previousToExclusive} THEN impressions ELSE 0 END) AS impressions_prev,
      CASE
        WHEN SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN impressions ELSE 0 END) > 0
        THEN SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN clicks ELSE 0 END) * 1.0
          / SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN impressions ELSE 0 END)
        ELSE 0
      END AS ctr,
      CASE
        WHEN SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN impressions ELSE 0 END) > 0
        THEN SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN position * impressions ELSE 0 END) * 1.0
          / SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN impressions ELSE 0 END)
        ELSE 0
      END AS position
    FROM gsc_daily_pages
    WHERE site_id = ${id} AND date >= ${range.previousFrom} AND date < ${range.toExclusive}
    GROUP BY page
    HAVING (
      SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN impressions ELSE 0 END) > 0
      OR SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN clicks ELSE 0 END) > 0
    )
    ORDER BY impressions DESC, clicks DESC
    LIMIT 100
  `);
  const topPages = numifyRows(topPagesRaw as Record<string, unknown>[], [
    'clicks',
    'clicks_prev',
    'impressions',
    'impressions_prev',
    'ctr',
    'position',
  ]).map((r) => ({
    ...r,
    delta_clicks: Number(r.clicks) - Number(r.clicks_prev),
  }));

  const topCountriesRaw = await db.execute(sql`
    SELECT country,
      SUM(clicks) AS clicks,
      SUM(impressions) AS impressions,
      CASE WHEN SUM(impressions) > 0 THEN SUM(clicks) * 1.0 / SUM(impressions) ELSE 0 END AS ctr,
      CASE WHEN SUM(impressions) > 0 THEN SUM(position * impressions) * 1.0 / SUM(impressions) ELSE 0 END AS position
    FROM gsc_daily_countries
    WHERE site_id = ${id} AND date >= ${range.from} AND date < ${range.toExclusive}
    GROUP BY country
    ORDER BY impressions DESC
    LIMIT 25
  `);

  const topCountries = numifyRows(topCountriesRaw as Record<string, unknown>[], [
    'clicks',
    'impressions',
    'ctr',
    'position',
  ]).map((c) => ({
    ...c,
    country_code: alpha3ToAlpha2(c.country as string) || null,
  }));

  const devices = await db.execute(sql`
    SELECT device,
      SUM(clicks) AS clicks,
      SUM(impressions) AS impressions,
      CASE WHEN SUM(impressions) > 0 THEN SUM(clicks) * 1.0 / SUM(impressions) ELSE 0 END AS ctr,
      CASE WHEN SUM(impressions) > 0 THEN SUM(position * impressions) * 1.0 / SUM(impressions) ELSE 0 END AS position
    FROM gsc_daily_devices
    WHERE site_id = ${id} AND date >= ${range.from} AND date < ${range.toExclusive}
    GROUP BY device
    ORDER BY impressions DESC
  `);

  // ── Per-query aggregation, current + previous, used for top + insights ──
  const queryRows = await db.execute(sql`
    SELECT query,
      SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN clicks ELSE 0 END) AS clicks,
      SUM(CASE WHEN date >= ${range.previousFrom} AND date < ${range.previousToExclusive} THEN clicks ELSE 0 END) AS clicks_prev,
      SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN impressions ELSE 0 END) AS impressions,
      SUM(CASE WHEN date >= ${range.previousFrom} AND date < ${range.previousToExclusive} THEN impressions ELSE 0 END) AS impressions_prev,
      SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN position * impressions ELSE 0 END) AS pos_num,
      SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN impressions ELSE 0 END) AS pos_den,
      SUM(CASE WHEN date >= ${range.previousFrom} AND date < ${range.previousToExclusive} THEN position * impressions ELSE 0 END) AS pos_num_prev,
      SUM(CASE WHEN date >= ${range.previousFrom} AND date < ${range.previousToExclusive} THEN impressions ELSE 0 END) AS pos_den_prev
    FROM gsc_daily
    WHERE site_id = ${id}
    GROUP BY query
    HAVING (
      SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN clicks ELSE 0 END) +
      SUM(CASE WHEN date >= ${range.previousFrom} AND date < ${range.previousToExclusive} THEN clicks ELSE 0 END) +
      SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN impressions ELSE 0 END) +
      SUM(CASE WHEN date >= ${range.previousFrom} AND date < ${range.previousToExclusive} THEN impressions ELSE 0 END)
    ) > 0
  `);

  const enriched = (queryRows as Record<string, unknown>[]).map((r) => {
    const clicks = Number(r.clicks) || 0;
    const clicks_prev = Number(r.clicks_prev) || 0;
    const impressions = Number(r.impressions) || 0;
    const impressions_prev = Number(r.impressions_prev) || 0;
    const pos_num = Number(r.pos_num) || 0;
    const pos_den = Number(r.pos_den) || 0;
    const pos_num_prev = Number(r.pos_num_prev) || 0;
    const pos_den_prev = Number(r.pos_den_prev) || 0;

    const position = pos_den ? pos_num / pos_den : 0;
    const positionPrev = pos_den_prev ? pos_num_prev / pos_den_prev : 0;
    const ctr = impressions ? clicks / impressions : 0;
    const deltaClicks = clicks - clicks_prev;
    const deltaPosition = positionPrev && position ? positionPrev - position : 0;
    let status: string;
    if (clicks_prev === 0 && clicks > 0) status = 'new';
    else if (clicks === 0 && clicks_prev > 0) status = 'lost';
    else if (deltaClicks > 0 || deltaPosition > 0.5) status = 'growing';
    else if (deltaClicks < 0 || deltaPosition < -0.5) status = 'declining';
    else status = 'stable';
    return {
      query: r.query as string,
      clicks_28d: clicks,
      clicks_prev_28d: clicks_prev,
      impressions_28d: impressions,
      position_28d: position,
      position_prev_28d: positionPrev,
      ctr_28d: ctr,
      delta_clicks: deltaClicks,
      delta_position: deltaPosition,
      status,
    };
  });

  const topQueries = [...enriched]
    .sort((a, b) => b.clicks_28d - a.clicks_28d || b.impressions_28d - a.impressions_28d)
    .slice(0, 100)
    .map((r) => ({
      query: r.query,
      clicks: r.clicks_28d,
      impressions: r.impressions_28d,
      ctr: r.ctr_28d,
      position: r.position_28d,
      delta_clicks: r.delta_clicks,
    }));

  const winners = enriched
    .filter((r) => r.status === 'growing')
    .sort((a, b) => b.delta_clicks - a.delta_clicks)
    .slice(0, 20);
  const losers = enriched
    .filter((r) => r.status === 'declining')
    .sort((a, b) => a.delta_clicks - b.delta_clicks)
    .slice(0, 20);
  const opportunities = enriched
    .filter((r) => r.position_28d >= 8 && r.position_28d <= 20 && r.impressions_28d >= 50)
    .sort((a, b) => b.impressions_28d - a.impressions_28d)
    .slice(0, 20);
  const quickWins = enriched
    .filter((r) => r.impressions_28d >= 100 && r.ctr_28d < 0.02 && r.position_28d <= 10)
    .sort((a, b) => b.impressions_28d - a.impressions_28d)
    .slice(0, 20);
  const lost = enriched
    .filter((r) => r.status === 'lost')
    .sort((a, b) => b.clicks_prev_28d - a.clicks_prev_28d)
    .slice(0, 20);
  const newQueries = enriched
    .filter((r) => r.status === 'new')
    .sort((a, b) => b.clicks_28d - a.clicks_28d)
    .slice(0, 20);

  // ── Anonymized share — totals minus sum of named queries.
  // Google hides ~50%+ of queries for privacy; surfacing the gap so users
  // don't think their query list is the whole story.
  const queryClicksSum = enriched.reduce((acc, r) => acc + r.clicks_28d, 0);
  const queryImpsSum = enriched.reduce((acc, r) => acc + r.impressions_28d, 0);
  const anonymized = {
    clicks: Math.max(0, totals.clicks - queryClicksSum),
    impressions: Math.max(0, totals.impressions - queryImpsSum),
    impressions_pct:
      totals.impressions > 0
        ? Math.max(0, totals.impressions - queryImpsSum) / totals.impressions
        : 0,
  };

  // ── Branded vs non-branded split (heuristic: query contains site name / domain root) ──
  const tokens = brandTokens(site);
  let brandedClicks = 0,
    brandedImps = 0,
    brandedCount = 0;
  let nonBrandedClicks = 0,
    nonBrandedImps = 0,
    nonBrandedCount = 0;
  for (const r of enriched) {
    if (isBranded(r.query, tokens)) {
      brandedClicks += r.clicks_28d;
      brandedImps += r.impressions_28d;
      brandedCount++;
    } else {
      nonBrandedClicks += r.clicks_28d;
      nonBrandedImps += r.impressions_28d;
      nonBrandedCount++;
    }
  }
  const branded = {
    clicks: brandedClicks,
    impressions: brandedImps,
    ctr: brandedImps > 0 ? brandedClicks / brandedImps : 0,
    queries: brandedCount,
  };
  const nonBranded = {
    clicks: nonBrandedClicks,
    impressions: nonBrandedImps,
    ctr: nonBrandedImps > 0 ? nonBrandedClicks / nonBrandedImps : 0,
    queries: nonBrandedCount,
  };

  // ── Position distribution (queries grouped by ranking bucket) ──
  const positionBuckets = POSITION_BUCKETS.map((b) => ({
    key: b.key,
    label: b.label,
    queries: 0,
    clicks: 0,
    impressions: 0,
  }));
  for (const r of enriched) {
    if (r.position_28d <= 0) continue;
    const bucket = positionBuckets.find((b, i) => {
      const def = POSITION_BUCKETS[i];
      return r.position_28d > def.min && r.position_28d <= def.max;
    });
    if (bucket) {
      bucket.queries++;
      bucket.clicks += r.clicks_28d;
      bucket.impressions += r.impressions_28d;
    }
  }

  // ── Page-level trends (precomputed by gsc-sync.computePageTrends) ──
  const pageTrendRows = await db.execute(sql`
    SELECT page, clicks_28d, clicks_prev_28d, delta_clicks, impressions_28d,
      position_28d, position_prev_28d, delta_position, ctr_28d, status
    FROM gsc_page_trends
    WHERE site_id = ${id}
  `);

  const pageWinners = (pageTrendRows as Record<string, unknown>[])
    .filter((r) => r.status === 'growing')
    .sort((a, b) => Number(b.delta_clicks) - Number(a.delta_clicks))
    .slice(0, 20);
  const pageLosers = (pageTrendRows as Record<string, unknown>[])
    .filter((r) => r.status === 'declining')
    .sort((a, b) => Number(a.delta_clicks) - Number(b.delta_clicks))
    .slice(0, 20);
  const pageOpportunities = (pageTrendRows as Record<string, unknown>[])
    .filter(
      (r) =>
        Number(r.position_28d) >= 8 &&
        Number(r.position_28d) <= 20 &&
        Number(r.impressions_28d) >= 50,
    )
    .sort((a, b) => Number(b.impressions_28d) - Number(a.impressions_28d))
    .slice(0, 20);

  // ── Generative AI Search (AI Overviews / AI Mode — already included in overall totals) ──
  const [aiTotalsRows, aiTimeSeriesRows, aiPreviousTimeSeriesRows, aiTopPagesRows] =
    await Promise.all([
      db.execute(sql`
        SELECT
          COUNT(*) AS total_rows,
          SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN clicks ELSE 0 END) AS clicks,
          SUM(CASE WHEN date >= ${range.previousFrom} AND date < ${range.previousToExclusive} THEN clicks ELSE 0 END) AS clicks_prev,
          SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN impressions ELSE 0 END) AS impressions,
          SUM(CASE WHEN date >= ${range.previousFrom} AND date < ${range.previousToExclusive} THEN impressions ELSE 0 END) AS impressions_prev
        FROM gsc_daily_ai_totals
        WHERE site_id = ${id}
      `),
      db.execute(sql`
        SELECT
          date,
          clicks,
          impressions,
          CASE WHEN impressions > 0 THEN clicks * 1.0 / impressions ELSE 0 END AS ctr
        FROM gsc_daily_ai_totals
        WHERE site_id = ${id} AND date >= ${range.from} AND date < ${range.toExclusive}
        ORDER BY date ASC
      `),
      db.execute(sql`
        SELECT
          date,
          clicks,
          impressions,
          CASE WHEN impressions > 0 THEN clicks * 1.0 / impressions ELSE 0 END AS ctr
        FROM gsc_daily_ai_totals
        WHERE site_id = ${id} AND date >= ${range.previousFrom} AND date < ${range.previousToExclusive}
        ORDER BY date ASC
      `),
      db.execute(sql`
        SELECT
          page,
          SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN clicks ELSE 0 END) AS clicks,
          SUM(CASE WHEN date >= ${range.previousFrom} AND date < ${range.previousToExclusive} THEN clicks ELSE 0 END) AS clicks_prev,
          SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN impressions ELSE 0 END) AS impressions,
          SUM(CASE WHEN date >= ${range.previousFrom} AND date < ${range.previousToExclusive} THEN impressions ELSE 0 END) AS impressions_prev,
          CASE
            WHEN SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN impressions ELSE 0 END) > 0
            THEN SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN clicks ELSE 0 END) * 1.0
              / SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN impressions ELSE 0 END)
            ELSE 0
          END AS ctr
        FROM gsc_daily_ai_pages
        WHERE site_id = ${id} AND date >= ${range.previousFrom} AND date < ${range.toExclusive}
        GROUP BY page
        HAVING (
          SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN impressions ELSE 0 END) > 0
          OR SUM(CASE WHEN date >= ${range.from} AND date < ${range.toExclusive} THEN clicks ELSE 0 END) > 0
        )
        ORDER BY impressions DESC, clicks DESC
        LIMIT 100
      `),
    ]);
  const aiTotalsRow = (aiTotalsRows[0] || {}) as Record<string, unknown>;
  const generativeAi = buildGenerativeAiSummary({
    totalsRow: aiTotalsRow,
    overallClicks: totals.clicks,
    overallImpressions: totals.impressions,
    hasSyncedData: Boolean(link.aiTotalsSyncedThrough) || Number(aiTotalsRow.total_rows) > 0,
    timeSeries: aiTimeSeriesRows as Record<string, unknown>[],
    previousTimeSeries: aiPreviousTimeSeriesRows as Record<string, unknown>[],
    topPages: aiTopPagesRows as Record<string, unknown>[],
  });

  return res.status(200).json({
    site,
    googleConnected: true,
    ...connectionMeta,
    linked: true,
    period: range.period,
    days: range.days,
    from: range.from,
    to: range.to,
    previousFrom: range.previousFrom,
    previousTo: range.previousTo,
    link: {
      property: link.gscProperty,
      status: link.status,
      lastSyncAt: link.lastSyncAt,
      lastError: isShared ? null : link.lastError,
    },
    measurementEligibility,
    totals,
    generativeAi,
    anonymized,
    // Raw db.execute() rows: SUM()/numeric columns arrive as strings — coerce
    // so frontend share math (device split, page/country bars) isn't garbage.
    timeSeries: numifyRows(timeSeries as Record<string, unknown>[], [
      'clicks',
      'impressions',
      'ctr',
      'position',
    ]),
    previousTimeSeries: numifyRows(previousTimeSeries as Record<string, unknown>[], [
      'clicks',
      'impressions',
      'ctr',
      'position',
    ]),
    topPages,
    topQueries,
    topCountries,
    devices: numifyRows(devices as Record<string, unknown>[], [
      'clicks',
      'impressions',
      'ctr',
      'position',
    ]),
    branded,
    nonBranded,
    positionBuckets,
    winners,
    losers,
    opportunities,
    quickWins,
    lost,
    newQueries,
    pageWinners,
    pageLosers,
    pageOpportunities,
  });
});

export const Route = createFileRoute('/api/sites/$id/gsc/data')({
  server: { handlers: allMethods(routeHandler) },
});
