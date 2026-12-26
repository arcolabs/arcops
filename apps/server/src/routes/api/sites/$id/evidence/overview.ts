import { createFileRoute } from '@tanstack/react-router';

import { withTenant } from '@/lib/db/tenant';
import { evidenceFreshness } from '@/lib/evidence-eligibility';
import {
  resolveGscDateRange,
  utcCalendarWindow,
  type UtcCalendarWindow,
} from '@/lib/gsc-date-range';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { allMethods } from '@/server/next-shim';

function number(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
}

function date(value: unknown): string | null {
  if (value == null) return null;
  const parsed = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function dateOnly(value: unknown): string | null {
  const parsed = date(value);
  return parsed?.slice(0, 10) ?? null;
}

function normalizeTrend(value: unknown): Array<{ date: string; clicks: number }> {
  let rows: unknown[] = [];
  if (Array.isArray(value)) rows = value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) rows = parsed;
    } catch {
      rows = [];
    }
  }
  return rows.flatMap((row) => {
    if (!row || typeof row !== 'object') return [];
    const candidate = row as Record<string, unknown>;
    const day = dateOnly(candidate.date);
    return day ? [{ date: day, clicks: number(candidate.clicks) }] : [];
  });
}

const routeHandler = withAuthOrToken(
  async function evidenceOverviewHandler(req: any, res: any) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const siteId = Number(req.query.id);
    if (!Number.isInteger(siteId) || siteId <= 0) {
      return res.status(400).json({ error: 'Invalid site id' });
    }

    return withTenant(req, res, async (tdb) => {
      const site = await tdb.siteWithSignals(siteId);
      if (!site) return res.status(404).json({ error: 'Site not found' });
      const gscRange = resolveGscDateRange({ period: '30d' });

      // The product_usage card's totals and per-day trend MUST share one UTC
      // calendar-day window so the additive counters (sessions = COUNT(*),
      // pageviews = pageview events in the window) reconcile: Σ trend.sessions
      // == totals.sessions and Σ trend.pageviews == totals.pageviews.
      // `utcCalendarWindow(7)` produces the same D-6..today label grid the trend
      // renders, paired with the matching timestamptz bounds the
      // totals/sparkline queries summarize.
      const usageWindow = utcCalendarWindow(7);

      const [gsc, sessionRows, sparkRows] = await Promise.all([
        tdb.gscEvidenceOverview30d(siteId, gscRange),
        tdb.sessionAggregatesByRange([siteId], usageWindow.range),
        tdb.visitorSparklineByRange([siteId], usageWindow.range),
      ]);

      const linkStatus = typeof gsc?.link_status === 'string' ? gsc.link_status : null;
      const organicLinked = Boolean(gsc?.gsc_property) && linkStatus !== 'disabled';
      const dataThrough = dateOnly(gsc?.data_through);
      const impressions = number(gsc?.impressions);
      const impressionsPrevious = number(gsc?.impressions_prev);
      const organicFreshness = evidenceFreshness({
        kind: 'search_performance',
        dataThrough,
        generatedAt: new Date(),
      });
      const positionDenominator = number(gsc?.position_denominator);
      const positionDenominatorPrevious = number(gsc?.position_denominator_prev);

      return res.status(200).json({
        verification: null,
        organic_search: {
          state: !organicLinked
            ? 'locked'
            : impressions === 0
              ? 'empty'
              : organicFreshness === 'stale'
                ? 'stale'
                : 'ready',
          source: 'Google Search Console',
          window: 'Last 30 days',
          data_through: dataThrough,
          last_sync_at: date(gsc?.last_sync_at),
          last_error: typeof gsc?.last_error === 'string' ? gsc.last_error : null,
          property: typeof gsc?.gsc_property === 'string' ? gsc.gsc_property : null,
          totals: {
            clicks: number(gsc?.clicks),
            clicks_previous: number(gsc?.clicks_prev),
            impressions,
            impressions_previous: impressionsPrevious,
            ctr: impressions > 0 ? number(gsc?.clicks) / impressions : 0,
            ctr_previous:
              impressionsPrevious > 0 ? number(gsc?.clicks_prev) / impressionsPrevious : 0,
            position:
              positionDenominator > 0 ? number(gsc?.position_numerator) / positionDenominator : 0,
            position_previous:
              positionDenominatorPrevious > 0
                ? number(gsc?.position_numerator_prev) / positionDenominatorPrevious
                : 0,
          },
          trend: normalizeTrend(gsc?.trend),
        },
        product_usage: buildProductUsageBlock(sessionRows[0] ?? null, sparkRows, usageWindow),
      });
    });
  },
  { requiredScope: 'read' },
);

// Build the product_usage evidence block. Totals and trend share `usageWindow`
// (a UTC calendar-day window) so additive counters reconcile:
//   Σ trend[*].sessions == totals.sessions, Σ trend[*].pageviews == totals.pageviews
// because both summarize the same rows under the same `Last 7 days' label.
// Distinct-count visitors cannot reconcile (per-day vs window-wide) and are
// exposed for display only. Exported for the disposable-Postgres regression
// test that proves this invariant under a session pinned to the
// rolling-vs-calendar gap.
export type ProductUsageBlock = {
  state: 'empty' | 'stale' | 'ready';
  source: 'Arcops Tracker';
  window: 'Last 7 days';
  last_event_at: string | null;
  totals: {
    visitors: number;
    visitors_previous: number;
    sessions: number;
    sessions_previous: number;
    pageviews: number;
    pageviews_previous: number;
    engaged_sessions: number;
    engaged_sessions_previous: number;
    engagement_rate: number;
    engagement_rate_previous: number;
    average_duration_seconds: number;
  };
  trend: Array<{ date: string; visitors: number; sessions: number; pageviews: number }>;
};

export function buildProductUsageBlock(
  sessionRow: { [key: string]: unknown } | null,
  sparkRows: { [key: string]: unknown }[],
  usageWindow: UtcCalendarWindow,
): ProductUsageBlock {
  const visitors = number(sessionRow?.visitors_now);
  const visitorsPrevious = number(sessionRow?.visitors_prev);
  const sessionCount = number(sessionRow?.sessions_now);
  const sessionCountPrevious = number(sessionRow?.sessions_prev);
  const pageviews = number(sessionRow?.pageviews_now);
  const pageviewsPrevious = number(sessionRow?.pageviews_prev);
  const engagedSessions = number(sessionRow?.engaged_sessions_now);
  const engagedSessionsPrevious = number(sessionRow?.engaged_sessions_prev);
  const lastEventAt = date(sessionRow?.last_at);
  const hasProductUsage = visitors > 0 || sessionCount > 0 || pageviews > 0;
  const productUsageStale =
    lastEventAt == null || Date.now() - new Date(lastEventAt).getTime() > 24 * 60 * 60 * 1000;

  const usageByDate = Object.fromEntries(
    sparkRows.flatMap((row) => {
      const day = dateOnly(row.d);
      return day
        ? [
            [
              day,
              {
                visitors: number(row.v),
                sessions: number(row.sessions),
                pageviews: number(row.pageviews),
              },
            ] as const,
          ]
        : [];
    }),
  );

  return {
    state: !hasProductUsage ? 'empty' : productUsageStale ? 'stale' : 'ready',
    source: 'Arcops Tracker',
    window: 'Last 7 days',
    last_event_at: lastEventAt,
    totals: {
      visitors,
      visitors_previous: visitorsPrevious,
      sessions: sessionCount,
      sessions_previous: sessionCountPrevious,
      pageviews,
      pageviews_previous: pageviewsPrevious,
      engaged_sessions: engagedSessions,
      engaged_sessions_previous: engagedSessionsPrevious,
      engagement_rate: sessionCount > 0 ? engagedSessions / sessionCount : 0,
      engagement_rate_previous:
        sessionCountPrevious > 0 ? engagedSessionsPrevious / sessionCountPrevious : 0,
      average_duration_seconds: Math.round(number(sessionRow?.avg_duration_now)),
    },
    trend: usageWindow.labels.map((day) => ({
      date: day,
      visitors: usageByDate[day]?.visitors ?? 0,
      sessions: usageByDate[day]?.sessions ?? 0,
      pageviews: usageByDate[day]?.pageviews ?? 0,
    })),
  };
}

export const Route = createFileRoute('/api/sites/$id/evidence/overview')({
  server: { handlers: allMethods(routeHandler) },
});
