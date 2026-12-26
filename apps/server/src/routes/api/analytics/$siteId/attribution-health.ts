import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { jsonError } from '@/lib/api-error';
import { db } from '@/lib/db';
import {
  maskCustomerEmail,
  shareLinkAllowsSection,
  shouldMaskShareEmails,
} from '@/lib/db/site-share-links';
import { sql } from 'drizzle-orm';
import { parseAllowedOrigins } from '@/lib/origin';
import { buildPollutedReferrerConditionSql } from '@/lib/referrer-filter';
import { withAuth } from '@/lib/withAuth';

// Attribution health — how trustworthy is this site's Stripe ↔ tracker
// bridge right now. Operators check revenue numbers daily; if the bridge is
// silently half-broken, all downstream UTM/channel metrics lie without any
// signal. This endpoint surfaces three orthogonal coverage ratios:
//
//   tracker_coverage  = customers with ts_visitor_id metadata      (product-side integration)
//   session_match     = of those, how many matched a session row   (tracker reachability)
//   utm_coverage      = of session-matched, how many had a UTM     (tracked-traffic mix)
//
// A fixed 30-day window keeps the signal stable regardless of the date range
// the user has selected elsewhere on the page.

const WINDOW_DAYS = 30;
const UNATTRIBUTED_LIMIT = 10;

const routeHandler = withAuth(async function handler(req: any, res: any) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!shareLinkAllowsSection(req.shareLink, 'revenue')) {
    return jsonError(res, {
      code: 'share_link_section_forbidden',
      message: 'This section is not included in the shared report link.',
      httpStatus: 403,
    });
  }

  const { siteId } = req.query;
  // Org membership for this site is enforced fail-closed by the withAuth
  // wrapper (extractSiteIdFromRequest + siteInRequestOrg). The legacy
  // per-user verifySiteAccess gate was retired with sites.user_id.

  const windowStart = new Date(Date.now() - WINDOW_DAYS * 24 * 60 * 60 * 1000);

  const [siteRow] = (await db.execute(
    sql`SELECT domain, allowed_origins FROM sites WHERE id = ${siteId} LIMIT 1`,
  )) as Array<{ domain: string | null; allowed_origins: string | null }>;
  const siteMeta = {
    domain: siteRow?.domain ?? null,
    allowedOrigins: parseAllowedOrigins(siteRow?.allowed_origins),
  };
  const customerPolluted = buildPollutedReferrerConditionSql(sql`first_referrer_domain`, siteMeta);
  const sessionPolluted = buildPollutedReferrerConditionSql(sql`referrer_domain`, siteMeta);

  const [agg] = await db.execute(sql`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN first_visitor_id IS NOT NULL THEN 1 ELSE 0 END) AS with_visitor,
      SUM(CASE WHEN first_session_id IS NOT NULL THEN 1 ELSE 0 END) AS with_session,
      SUM(CASE WHEN first_utm_source  IS NOT NULL THEN 1 ELSE 0 END) AS with_utm,
      SUM(CASE WHEN first_referrer_domain IS NOT NULL AND first_referrer_domain != '' AND NOT ${customerPolluted} THEN 1 ELSE 0 END) AS with_clean_referrer,
      SUM(CASE WHEN first_referrer_domain IS NOT NULL AND first_referrer_domain != '' AND ${customerPolluted} THEN 1 ELSE 0 END) AS with_polluted_referrer
    FROM stripe_customers
    WHERE site_id = ${siteId}
      AND created_at >= ${windowStart.toISOString()}
  `);

  const [sessAgg] = await db.execute(sql`
    SELECT
      COUNT(*) FILTER (WHERE referrer_domain IS NOT NULL AND referrer_domain != '') AS with_referrer,
      COUNT(*) FILTER (WHERE referrer_domain IS NOT NULL AND referrer_domain != '' AND ${sessionPolluted}) AS polluted_referrer
    FROM sessions
    WHERE site_id = ${siteId}
      AND started_at >= ${windowStart.toISOString()}
  `);

  const total = Number((agg as any)?.total ?? 0);
  const withVisitor = Number((agg as any)?.with_visitor ?? 0);
  const withSession = Number((agg as any)?.with_session ?? 0);
  const withUtm = Number((agg as any)?.with_utm ?? 0);
  const withCleanReferrer = Number((agg as any)?.with_clean_referrer ?? 0);
  const withPollutedReferrer = Number((agg as any)?.with_polluted_referrer ?? 0);
  const sessionsWithReferrer = Number((sessAgg as any)?.with_referrer ?? 0);
  const sessionsPollutedReferrer = Number((sessAgg as any)?.polluted_referrer ?? 0);

  // Recent customers with zero tracker signal — drill-down candidates. We
  // pick last 7 days (not the full window) so the list stays short and
  // actionable; fixing old ones is usually not worth the operator's time.
  const recentUnattributedWindow = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const recentUnattributed = (await db.execute(sql`
    SELECT stripe_customer_id, email, created_at
    FROM stripe_customers
    WHERE site_id = ${siteId}
      AND created_at >= ${recentUnattributedWindow.toISOString()}
      AND first_visitor_id IS NULL
    ORDER BY created_at DESC
    LIMIT ${UNATTRIBUTED_LIMIT}
  `)) as any[];

  // Ratios: report null when denominator is zero so the UI can render "—"
  // instead of a misleading 0% or NaN.
  const trackerCoverage = total > 0 ? withVisitor / total : null;
  const sessionMatch = withVisitor > 0 ? withSession / withVisitor : null;
  const utmCoverage = withSession > 0 ? withUtm / withSession : null;
  const cleanReferrerCoverage = withSession > 0 ? withCleanReferrer / withSession : null;
  const pollutedSelfReferrerPct =
    sessionsWithReferrer > 0
      ? Math.round((sessionsPollutedReferrer / sessionsWithReferrer) * 1000) / 10
      : 0;

  // Status verdict drives the UI badge. Thresholds are tuned for 10+ customer
  // samples — below that we report `insufficient_data` so a fresh site isn't
  // permanently flagged "broken" while it accumulates its first few rows.
  let status: 'healthy' | 'degraded' | 'broken' | 'insufficient_data';
  if (total < 10) {
    status = 'insufficient_data';
  } else if (trackerCoverage === null || trackerCoverage < 0.3) {
    status = 'broken';
  } else if (trackerCoverage < 0.8) {
    status = 'degraded';
  } else {
    status = 'healthy';
  }

  const isShared = Boolean(req.shareLink);
  const maskEmails = shouldMaskShareEmails(req.shareLink);

  res.status(200).json({
    window_days: WINDOW_DAYS,
    status,
    customers: {
      total,
      with_visitor_metadata: withVisitor,
      with_session_match: withSession,
      with_any_utm: withUtm,
      with_clean_referrer: withCleanReferrer,
      with_polluted_referrer: withPollutedReferrer,
    },
    ratios: {
      tracker_coverage: trackerCoverage,
      session_match: sessionMatch,
      utm_coverage: utmCoverage,
      clean_referrer_coverage: cleanReferrerCoverage,
      polluted_self_referrer_pct: pollutedSelfReferrerPct,
    },
    recent_unattributed: recentUnattributed.map((r) => ({
      stripe_customer_id: isShared ? null : r.stripe_customer_id,
      email: maskEmails ? maskCustomerEmail(r.email) : r.email,
      created_at: r.created_at,
    })),
  });
});

export const Route = createFileRoute('/api/analytics/$siteId/attribution-health')({
  server: { handlers: allMethods(routeHandler) },
});
