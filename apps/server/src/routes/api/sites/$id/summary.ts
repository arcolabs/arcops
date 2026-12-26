import { createFileRoute } from '@tanstack/react-router';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { withTenant } from '@/lib/db/tenant';
import { allMethods } from '@/server/next-shim';
import { evaluateRevenueSilence, normalizeTimestampIso } from '@/lib/metrics/revenue-silence';
import { utcDayKey } from '@/lib/utc-day';

const routeHandler = withAuthOrToken(
  async function siteSummaryHandler(req: any, res: any) {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return res.status(405).json({ error: 'Method not allowed' });
    }

    const siteId = Number(req.query.id);
    if (!Number.isInteger(siteId) || siteId <= 0) {
      return res.status(400).json({ error: 'Invalid site id' });
    }

    return withTenant(req, res, async (tdb) => {
      const startedAt = performance.now();
      const site = await tdb.siteWithSignals(siteId);
      if (!site) return res.status(404).json({ error: 'Site not found' });

      const [sessionRows, pageviewRows, conversionRows, lastChargeRows, sparkRows] =
        await Promise.all([
          tdb.sessionAggregates14d([siteId]),
          tdb.pageviews7dBySite([siteId]),
          tdb.conversionAggregates14d([siteId]),
          tdb.lastChargeBySite([siteId]),
          tdb.visitorSparkline7d([siteId]),
        ]);

      const sessions = sessionRows[0];
      const conversions = conversionRows[0];
      const visitorsNow = Number(sessions?.visitors_now) || 0;
      const visitorsPrev = Number(sessions?.visitors_prev) || 0;
      const conversionCount = Number(conversions?.count_now) || 0;
      const conversions14d = conversionCount + (Number(conversions?.count_prev) || 0);
      const now = Date.now();
      const lastAt = sessions?.last_at ?? null;
      const lastAtMs = lastAt ? new Date(lastAt).getTime() : null;
      const lastChargeAt = normalizeTimestampIso(lastChargeRows[0]?.last_charge_at);
      const revenueSilence = evaluateRevenueSilence({
        hasStripe: Boolean(site.has_stripe),
        archivedAt: site.archived_at,
        visitors7d: visitorsNow,
        conversions14d,
        lastChargeAt,
        createdAt: site.created_at,
        nowMs: now,
      });
      const visitorsDelta =
        visitorsPrev > 0 ? (visitorsNow - visitorsPrev) / visitorsPrev : visitorsNow > 0 ? 1 : 0;
      const sparkByDate = Object.fromEntries(
        sparkRows.map((row) => [
          row.d instanceof Date ? utcDayKey(row.d) : String(row.d).slice(0, 10),
          Number(row.v),
        ]),
      );

      res.setHeader('Server-Timing', `db;dur=${(performance.now() - startedAt).toFixed(1)}`);
      return res.status(200).json({
        site: {
          ...site,
          visitors_7d: visitorsNow,
          visitors_prev_7d: visitorsPrev,
          visitors_wow_delta: visitorsDelta,
          pageviews_7d: Number(pageviewRows[0]?.v) || 0,
          conversions_7d: conversionCount,
          revenue_7d_cents: Number(conversions?.revenue_now) || 0,
          conversion_rate_7d: visitorsNow > 0 ? conversionCount / visitorsNow : 0,
          last_event_at: lastAt,
          last_charge_at: lastChargeAt,
          is_stale: lastAtMs == null || now - lastAtMs > 24 * 60 * 60 * 1000,
          is_dropping: visitorsPrev >= 50 && visitorsDelta < -0.4,
          revenue_silent: revenueSilence.revenue_silent,
          silent_revenue_days: revenueSilence.silent_revenue_days,
          sparkline: last7Days().map((date) => ({
            date,
            visitors: sparkByDate[date] ?? 0,
          })),
        },
      });
    });
  },
  { requiredScope: 'read' },
);

function last7Days(): string[] {
  const days: string[] = [];
  const now = new Date();
  for (let offset = 6; offset >= 0; offset -= 1) {
    days.push(utcDayKey(new Date(now.getTime() - offset * 86_400_000)));
  }
  return days;
}

export const Route = createFileRoute('/api/sites/$id/summary')({
  server: { handlers: allMethods(routeHandler) },
});
