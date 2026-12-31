import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { db } from '@/lib/db';
import { siteInRequestOrg } from '@/lib/db/tenant';
import { sql } from 'drizzle-orm';
import { parseAllowedOrigins } from '@/lib/origin';
import { buildPollutedReferrerConditionSql } from '@/lib/referrer-filter';
import { withAuthOrToken } from '@/lib/withAuthOrToken';

// Read-only attribution coverage probe. Counts:
// - customers_total / customers_with_first_visitor / customers_with_first_utm
//   / customers_with_first_referrer (clean, non-self/bounce)
//   → distinguishes organic-dominant traffic from broken attribution.
// - polluted_self_referrer_pct
//   → percentage of sessions with a referrer_domain that are self-referrals or
//     OAuth/payment bounce hosts (historical or tracker misconfiguration signal).
// - visitor_emails_total / unique_emails
//   → tells you whether ts.identify(email) is actually firing on the product.
// - matchable_unattributed
//   → count `arcops attribution backfill --all` would attribute right now.

const routeHandler = withAuthOrToken(
  async function handler(req: any, res: any) {
    if (req.method !== 'GET') {
      return res.status(405).json({ error: 'Method not allowed' });
    }
    const siteId = Number(req.query.id);
    if (!Number.isFinite(siteId)) {
      return res.status(400).json({ error: 'Invalid site id' });
    }
    if (!(await siteInRequestOrg(req, siteId))) {
      return res.status(404).json({ error: 'Site not found' });
    }

    const [siteRow] = (await db.execute(
      sql`SELECT domain, allowed_origins FROM sites WHERE id = ${siteId} LIMIT 1`,
    )) as Array<{ domain: string | null; allowed_origins: string | null }>;
    const siteMeta = {
      domain: siteRow?.domain ?? null,
      allowedOrigins: parseAllowedOrigins(siteRow?.allowed_origins),
    };
    const customerPolluted = buildPollutedReferrerConditionSql(
      sql`first_referrer_domain`,
      siteMeta,
    );
    const sessionPolluted = buildPollutedReferrerConditionSql(sql`referrer_domain`, siteMeta);

    const daysRaw = req.query.days;
    const days =
      daysRaw !== undefined && Number.isFinite(Number(daysRaw)) && Number(daysRaw) > 0
        ? Math.min(3650, Math.floor(Number(daysRaw)))
        : null;
    const sessionWindowSql =
      days !== null ? sql` AND started_at >= NOW() - make_interval(days => ${days})` : sql``;

    const rows = (await db.execute(sql`
    WITH c AS (
      SELECT
        COUNT(*) AS total,
        COUNT(*) FILTER (WHERE first_visitor_id IS NOT NULL) AS with_first_visitor,
        COUNT(*) FILTER (WHERE first_utm_source IS NOT NULL) AS with_first_utm,
        COUNT(*) FILTER (
          WHERE first_referrer_domain IS NOT NULL
            AND first_referrer_domain != ''
            AND NOT ${customerPolluted}
        ) AS with_clean_first_referrer,
        COUNT(*) FILTER (
          WHERE first_utm_source IS NOT NULL
            OR (
              first_referrer_domain IS NOT NULL
              AND first_referrer_domain != ''
              AND NOT ${customerPolluted}
            )
        ) AS with_any_clean_source,
        COUNT(*) FILTER (
          WHERE first_referrer_domain IS NOT NULL
            AND first_referrer_domain != ''
            AND ${customerPolluted}
        ) AS with_polluted_first_referrer
      FROM stripe_customers
      WHERE site_id = ${siteId}
    ),
    s AS (
      SELECT
        COUNT(*) FILTER (WHERE referrer_domain IS NOT NULL AND referrer_domain != '') AS sessions_with_referrer,
        COUNT(*) FILTER (
          WHERE referrer_domain IS NOT NULL
            AND referrer_domain != ''
            AND ${sessionPolluted}
        ) AS sessions_polluted_referrer
      FROM sessions
      WHERE site_id = ${siteId}${sessionWindowSql}
    ),
    e AS (
      SELECT
        COUNT(*) AS total,
        COUNT(DISTINCT email_hash) AS unique_emails
      FROM visitor_emails
      WHERE site_id = ${siteId}
    ),
    m AS (
      SELECT COUNT(*) AS matchable
      FROM stripe_customers sc
      WHERE sc.site_id = ${siteId}
        AND sc.first_visitor_id IS NULL
        AND sc.email_hash IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM visitor_emails ve
          WHERE ve.site_id = ${siteId}
            AND ve.email_hash = sc.email_hash
        )
    )
    SELECT
      c.total::int AS customers_total,
      c.with_first_visitor::int AS customers_with_first_visitor,
      c.with_first_utm::int AS customers_with_first_utm,
      c.with_clean_first_referrer::int AS customers_with_first_referrer,
      c.with_any_clean_source::int AS customers_with_any_clean_source,
      c.with_polluted_first_referrer::int AS customers_with_polluted_referrer,
      s.sessions_with_referrer::int AS sessions_with_referrer,
      s.sessions_polluted_referrer::int AS sessions_polluted_referrer,
      e.total::int AS visitor_emails_total,
      e.unique_emails::int AS visitor_emails_unique_emails,
      m.matchable::int AS matchable_unattributed
    FROM c, s, e, m
  `)) as Array<{
      customers_total: number;
      customers_with_first_visitor: number;
      customers_with_first_utm: number;
      customers_with_first_referrer: number;
      customers_with_any_clean_source: number;
      customers_with_polluted_referrer: number;
      sessions_with_referrer: number;
      sessions_polluted_referrer: number;
      visitor_emails_total: number;
      visitor_emails_unique_emails: number;
      matchable_unattributed: number;
    }>;

    const row = rows[0];
    const roundPct = (num: number, den: number) =>
      den > 0 ? Math.round((num / den) * 1000) / 10 : 0;

    res.status(200).json({
      ...row,
      window_days: days,
      utm_share_pct: roundPct(row.customers_with_first_utm, row.customers_total),
      clean_referrer_share_pct: roundPct(row.customers_with_first_referrer, row.customers_total),
      polluted_self_referrer_pct: roundPct(
        row.sessions_polluted_referrer,
        row.sessions_with_referrer,
      ),
    });
  },
  { requiredScope: { GET: 'read' } },
);

export const Route = createFileRoute('/api/sites/$id/attribution-diag')({
  server: { handlers: allMethods(routeHandler) },
});
