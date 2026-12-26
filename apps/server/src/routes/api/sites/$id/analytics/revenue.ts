import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { jsonError } from '@/lib/api-error';
import { db } from '@/lib/db';
import { shareLinkAllowsSection } from '@/lib/db/site-share-links';
import { sql, eq, and } from 'drizzle-orm';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { parseDateRange, numifyRows } from '@/lib/analytics';
import { stripeOwnershipScopeCondition } from '@/lib/stripe-ownership-scope';
import { trendGranularity } from '@/lib/trend-granularity';
import { sites } from '@/db/schema';

// Derived revenue metrics — all query-time, no materialization. The underlying
// stripe_* tables are the source of truth; this endpoint is a pure projection.

const routeHandler = withAuthOrToken(async function handler(req: any, res: any) {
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

  const { id: siteIdStr, touch } = req.query;
  const siteId = Number(siteIdStr);
  if (!siteId) return res.status(400).json({ error: 'Invalid site id' });

  const [site] = await db
    .select({ id: sites.id, name: sites.name, domain: sites.domain })
    .from(sites)
    .where(and(eq(sites.id, siteId), eq(sites.orgId, req.org.orgId)));
  if (!site) return res.status(404).json({ error: 'Site not found' });

  const range = parseDateRange(req.query);
  const utmTouch = touch === 'last' ? 'last' : 'first';
  const scope = stripeOwnershipScopeCondition(sql`${siteId}`);
  const scopeCharge = stripeOwnershipScopeCondition(sql`${siteId}`, undefined, {
    table: 'charges',
  });
  const scopeRefund = stripeOwnershipScopeCondition(sql`${siteId}`, undefined, {
    table: 'refunds',
  });
  const scopeCh = stripeOwnershipScopeCondition(sql`${siteId}`, 'ch', { table: 'charges' });

  // ── MRR snapshot (status-level, not date-filtered) ──
  const mrrRows = await db.execute(sql`
    SELECT
      COALESCE(SUM(CASE WHEN status = 'active' THEN mrr_cents ELSE 0 END), 0) AS committed_cents,
      COALESCE(SUM(CASE WHEN status = 'past_due' THEN mrr_cents ELSE 0 END), 0) AS past_due_cents,
      COALESCE(SUM(CASE WHEN status = 'trialing' THEN mrr_cents ELSE 0 END), 0) AS trialing_cents,
      SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_subs,
      SUM(CASE WHEN status = 'past_due' THEN 1 ELSE 0 END) AS past_due_subs,
      SUM(CASE WHEN status = 'trialing' THEN 1 ELSE 0 END) AS trialing_subs
    FROM stripe_subscriptions WHERE site_id = ${siteId}
      AND status IS DISTINCT FROM 'detached'${scope}
  `);
  const mrrRow: any = (mrrRows as any[])[0] ?? {};

  const activeCustomersRows = await db.execute(sql`
    SELECT COUNT(DISTINCT stripe_customer_id) AS n
    FROM stripe_subscriptions
    WHERE site_id = ${siteId} AND status = 'active' AND stripe_customer_id IS NOT NULL${scope}
  `);
  const activeCustomersRow: any = (activeCustomersRows as any[])[0] ?? {};

  // ── Revenue within the selected window ──
  const grossRows = await db.execute(sql`
    SELECT
      COALESCE(SUM(amount_cents), 0) AS gross_cents,
      COUNT(*) AS charge_count,
      COUNT(DISTINCT stripe_customer_id) AS paying_customers
    FROM stripe_charges
    WHERE site_id = ${siteId}
      AND status = 'succeeded'
      AND captured_at BETWEEN ${range.fromDt} AND ${range.toDt}${scopeCharge}
  `);
  const grossRow: any = (grossRows as any[])[0] ?? {};

  const refundsRows = await db.execute(sql`
    SELECT
      COALESCE(SUM(CASE WHEN kind = 'refund' AND (status = 'succeeded' OR status IS NULL) THEN amount_cents ELSE 0 END), 0) AS refund_cents,
      COALESCE(SUM(CASE WHEN kind = 'dispute_withdrawn' THEN amount_cents ELSE 0 END), 0) AS dispute_withdrawn_cents,
      COALESCE(SUM(CASE WHEN kind = 'dispute_reversed' THEN amount_cents ELSE 0 END), 0) AS dispute_reversed_cents
    FROM stripe_refunds
    WHERE site_id = ${siteId}
      AND created_at BETWEEN ${range.fromDt} AND ${range.toDt}${scopeRefund}
  `);
  const refundsRow: any = (refundsRows as any[])[0] ?? {};

  const netCents =
    Number(grossRow.gross_cents) -
    Number(refundsRow.refund_cents) -
    Number(refundsRow.dispute_withdrawn_cents) +
    Number(refundsRow.dispute_reversed_cents);

  // Adaptive bucket size: all values here are additive money sums, so
  // re-bucketing stays exact; only the calendar grid and GROUP BY key change.
  const granularity = trendGranularity(range);
  const chargeBucketSql =
    granularity === 'month'
      ? sql`date_trunc('month', captured_at AT TIME ZONE 'UTC')::date`
      : granularity === 'week'
        ? sql`date_trunc('week', captured_at AT TIME ZONE 'UTC')::date`
        : sql`(captured_at AT TIME ZONE 'UTC')::date`;
  const adjustmentBucketSql =
    granularity === 'month'
      ? sql`date_trunc('month', created_at AT TIME ZONE 'UTC')::date`
      : granularity === 'week'
        ? sql`date_trunc('week', created_at AT TIME ZONE 'UTC')::date`
        : sql`(created_at AT TIME ZONE 'UTC')::date`;
  const seriesStartSql =
    granularity === 'month'
      ? sql`date_trunc('month', (${range.fromDt}::timestamptz AT TIME ZONE 'UTC')::date)::date`
      : granularity === 'week'
        ? sql`date_trunc('week', (${range.fromDt}::timestamptz AT TIME ZONE 'UTC')::date)::date`
        : sql`(${range.fromDt}::timestamptz AT TIME ZONE 'UTC')::date`;
  const seriesStepSql =
    granularity === 'month'
      ? sql`interval '1 month'`
      : granularity === 'week'
        ? sql`interval '1 week'`
        : sql`interval '1 day'`;

  const revenueTimeSeries = (await db.execute(sql`
    WITH days AS (
      SELECT generate_series(
        ${seriesStartSql},
        (${range.toDt}::timestamptz AT TIME ZONE 'UTC')::date,
        ${seriesStepSql}
      )::date AS day
    ),
    daily_charges AS (
      SELECT
        ${chargeBucketSql} AS day,
        COALESCE(SUM(amount_cents), 0) AS gross_cents
      FROM stripe_charges
      WHERE site_id = ${siteId}
        AND status = 'succeeded'
        AND captured_at BETWEEN ${range.fromDt} AND ${range.toDt}${scopeCharge}
      GROUP BY day
    ),
    daily_adjustments AS (
      SELECT
        ${adjustmentBucketSql} AS day,
        COALESCE(SUM(CASE WHEN kind = 'refund' AND (status = 'succeeded' OR status IS NULL) THEN amount_cents ELSE 0 END), 0) AS refund_cents,
        COALESCE(SUM(CASE WHEN kind = 'dispute_withdrawn' THEN amount_cents ELSE 0 END), 0) AS dispute_withdrawn_cents,
        COALESCE(SUM(CASE WHEN kind = 'dispute_reversed' THEN amount_cents ELSE 0 END), 0) AS dispute_reversed_cents
      FROM stripe_refunds
      WHERE site_id = ${siteId}
        AND created_at BETWEEN ${range.fromDt} AND ${range.toDt}${scopeRefund}
      GROUP BY day
    )
    SELECT
      to_char(days.day, 'YYYY-MM-DD') AS date,
      COALESCE(daily_charges.gross_cents, 0) AS gross_cents,
      (
        -COALESCE(daily_adjustments.refund_cents, 0)
        -COALESCE(daily_adjustments.dispute_withdrawn_cents, 0)
        +COALESCE(daily_adjustments.dispute_reversed_cents, 0)
      ) AS adjustment_cents,
      (
        COALESCE(daily_charges.gross_cents, 0)
        -COALESCE(daily_adjustments.refund_cents, 0)
        -COALESCE(daily_adjustments.dispute_withdrawn_cents, 0)
        +COALESCE(daily_adjustments.dispute_reversed_cents, 0)
      ) AS net_cents
    FROM days
    LEFT JOIN daily_charges ON daily_charges.day = days.day
    LEFT JOIN daily_adjustments ON daily_adjustments.day = days.day
    ORDER BY days.day
  `)) as any[];

  // ── Product-type breakdown within window ──
  const byProductType = (await db.execute(sql`
    SELECT
      COALESCE(product_type, 'unclassified') AS product_type,
      COUNT(*) AS charges,
      COALESCE(SUM(amount_cents), 0) AS amount_cents
    FROM stripe_charges
    WHERE site_id = ${siteId}
      AND status = 'succeeded'
      AND captured_at BETWEEN ${range.fromDt} AND ${range.toDt}${scopeCharge}
    GROUP BY product_type
    ORDER BY amount_cents DESC
  `)) as any[];

  const unclassifiedRows = await db.execute(sql`
    SELECT COUNT(*) AS n FROM stripe_charges
    WHERE site_id = ${siteId} AND (product_type IS NULL OR product_type = 'unclassified')${scopeCharge}
  `);
  const unclassifiedRow: any = (unclassifiedRows as any[])[0] ?? {};

  // ── PAYG / topup metrics ──
  const marRows = await db.execute(sql`
    SELECT COALESCE(SUM(amount_cents), 0) AS mar_cents
    FROM stripe_charges
    WHERE site_id = ${siteId} AND product_type = 'topup'
      AND status = 'succeeded'
      AND captured_at BETWEEN ${range.fromDt} AND ${range.toDt}${scopeCharge}
  `);
  const marRow: any = (marRows as any[])[0] ?? {};

  const repeatRows = await db.execute(sql`
    WITH topup_counts AS (
      SELECT stripe_customer_id, COUNT(*) AS cnt
      FROM stripe_charges
      WHERE site_id = ${siteId} AND product_type = 'topup'
        AND status = 'succeeded'
        AND stripe_customer_id IS NOT NULL
        AND captured_at >= now() - interval '90 days'${scopeCharge}
      GROUP BY stripe_customer_id
    )
    SELECT
      COUNT(*) AS total_topup_customers,
      SUM(CASE WHEN cnt >= 2 THEN 1 ELSE 0 END) AS repeat_customers
    FROM topup_counts
  `);
  const repeatRow: any = (repeatRows as any[])[0] ?? {};

  const repeatRate =
    Number(repeatRow.total_topup_customers) > 0
      ? Number(repeatRow.repeat_customers) / Number(repeatRow.total_topup_customers)
      : 0;

  const arpuCents =
    Number(grossRow.paying_customers) > 0
      ? Math.round(Number(grossRow.gross_cents) / Number(grossRow.paying_customers))
      : 0;

  // ── Monthly churn (calendar month containing range.toDt) ──
  const toDate = new Date(range.toDt);
  const monthStart = new Date(
    Date.UTC(toDate.getUTCFullYear(), toDate.getUTCMonth(), 1),
  ).toISOString();
  const monthEnd = new Date(
    Date.UTC(toDate.getUTCFullYear(), toDate.getUTCMonth() + 1, 0, 23, 59, 59),
  ).toISOString();

  const churnRows = await db.execute(sql`
    SELECT
      (SELECT COUNT(DISTINCT stripe_customer_id) FROM stripe_subscriptions
         WHERE site_id = ${siteId}
           AND status IS DISTINCT FROM 'detached'
           AND started_at IS NOT NULL
           AND started_at < ${monthStart}
           AND (canceled_at IS NULL OR canceled_at >= ${monthStart})${scope}
      ) AS active_at_start,
      (SELECT COUNT(DISTINCT stripe_customer_id) FROM stripe_subscriptions
         WHERE site_id = ${siteId}
           AND status IS DISTINCT FROM 'detached'
           AND canceled_at IS NOT NULL
           AND canceled_at BETWEEN ${monthStart} AND ${monthEnd}${scope}
      ) AS canceled_this_month
  `);
  const churnRow: any = (churnRows as any[])[0] ?? {};

  const churnRate =
    Number(churnRow.active_at_start) > 0
      ? Number(churnRow.canceled_this_month) / Number(churnRow.active_at_start)
      : 0;

  // ── LTV (simple) ──
  const mrrPerActive =
    Number(activeCustomersRow.n) > 0
      ? Number(mrrRow.committed_cents) / Number(activeCustomersRow.n)
      : 0;
  const ltvCents = churnRate > 0 && mrrPerActive > 0 ? Math.round(mrrPerActive / churnRate) : null;

  // ── Revenue by UTM / acquisition source (first- or last-touch on the customer) ──
  const srcCol = utmTouch === 'last' ? 'sc.last_utm_source' : 'sc.first_utm_source';
  const refCol = utmTouch === 'last' ? 'sc.last_referrer_domain' : 'sc.first_referrer_domain';
  const medCol = utmTouch === 'last' ? 'sc.last_utm_medium' : 'sc.first_utm_medium';
  const campCol = utmTouch === 'last' ? 'sc.last_utm_campaign' : 'sc.first_utm_campaign';

  const byUtm = (await db.execute(sql`
    SELECT
      COALESCE(
        NULLIF(${sql.raw(srcCol)}, ''),
        NULLIF(${sql.raw(refCol)}, ''),
        CASE WHEN sc.first_visitor_id IS NOT NULL THEN 'direct' ELSE '__unattributed__' END
      ) AS utm_source,
      COALESCE(${sql.raw(medCol)}, '') AS utm_medium,
      COALESCE(${sql.raw(campCol)}, '') AS utm_campaign,
      COALESCE(SUM(ch.amount_cents), 0) AS revenue_cents,
      COUNT(DISTINCT ch.stripe_customer_id) AS customers,
      COUNT(*) AS charges
    FROM stripe_charges ch
    LEFT JOIN stripe_customers sc
      ON sc.site_id = ch.site_id AND sc.stripe_customer_id = ch.stripe_customer_id
    WHERE ch.site_id = ${siteId}
      AND ch.status = 'succeeded'
      AND ch.captured_at BETWEEN ${range.fromDt} AND ${range.toDt}${scopeCh}
    GROUP BY utm_source, utm_medium, utm_campaign
    ORDER BY revenue_cents DESC
    LIMIT 50
  `)) as any[];

  // ── Topup cohort retention matrix (last 12 cohorts × 12 offsets) ──
  const cohortRows = (await db.execute(sql`
    SELECT stripe_customer_id, to_char(MIN(captured_at) AT TIME ZONE 'UTC', 'YYYY-MM') AS cohort
    FROM stripe_charges
    WHERE site_id = ${siteId} AND product_type = 'topup'
      AND status = 'succeeded'
      AND stripe_customer_id IS NOT NULL
      AND captured_at IS NOT NULL${scopeCharge}
    GROUP BY stripe_customer_id
  `)) as Array<{ stripe_customer_id: string; cohort: string }>;

  const activityRows = (await db.execute(sql`
    SELECT DISTINCT stripe_customer_id, to_char(captured_at AT TIME ZONE 'UTC', 'YYYY-MM') AS month
    FROM stripe_charges
    WHERE site_id = ${siteId} AND product_type = 'topup'
      AND status = 'succeeded'
      AND stripe_customer_id IS NOT NULL
      AND captured_at IS NOT NULL${scopeCharge}
  `)) as Array<{ stripe_customer_id: string; month: string }>;

  const cohortOf = new Map<string, string>();
  const cohortSize = new Map<string, number>();
  for (const row of cohortRows) {
    cohortOf.set(row.stripe_customer_id, row.cohort);
    cohortSize.set(row.cohort, (cohortSize.get(row.cohort) || 0) + 1);
  }

  const diffMonths = (earlier: string, later: string) => {
    const [ey, em] = earlier.split('-').map(Number);
    const [ly, lm] = later.split('-').map(Number);
    return (ly - ey) * 12 + (lm - em);
  };

  const matrixCounts = new Map<string, Map<number, number>>();
  for (const row of activityRows) {
    const cohort = cohortOf.get(row.stripe_customer_id);
    if (!cohort) continue;
    const offset = diffMonths(cohort, row.month);
    if (offset < 0 || offset > 11) continue;
    if (!matrixCounts.has(cohort)) matrixCounts.set(cohort, new Map());
    const m = matrixCounts.get(cohort)!;
    m.set(offset, (m.get(offset) || 0) + 1);
  }

  const allCohorts = Array.from(cohortSize.keys()).sort().slice(-12);
  const now = new Date();
  const currentMonthKey = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const cohortMatrix = allCohorts.map((cohort) => {
    const size = cohortSize.get(cohort) || 0;
    const row = matrixCounts.get(cohort);
    const maxObservableOffset = diffMonths(cohort, currentMonthKey);
    const retention: Array<number | null> = [];
    for (let i = 0; i < 12; i++) {
      if (i > maxObservableOffset) {
        retention.push(null);
        continue;
      }
      const count = row?.get(i) ?? 0;
      retention.push(size > 0 ? count / size : null);
    }
    return { cohort, size, retention };
  });

  res.status(200).json({
    site: { id: site.id, name: site.name, domain: site.domain },
    range: { from: range.from, to: range.to },
    granularity,
    utmTouch,
    mrr: {
      committed_cents: Number(mrrRow.committed_cents),
      past_due_cents: Number(mrrRow.past_due_cents),
      trialing_cents: Number(mrrRow.trialing_cents),
      arr_cents: Number(mrrRow.committed_cents) * 12,
      active_subs: Number(mrrRow.active_subs),
      past_due_subs: Number(mrrRow.past_due_subs),
      trialing_subs: Number(mrrRow.trialing_subs),
      active_customers: Number(activeCustomersRow.n),
      mrr_per_active_cents: Math.round(mrrPerActive),
    },
    revenue: {
      gross_cents: Number(grossRow.gross_cents),
      net_cents: netCents,
      refund_cents: Number(refundsRow.refund_cents),
      dispute_withdrawn_cents: Number(refundsRow.dispute_withdrawn_cents),
      dispute_reversed_cents: Number(refundsRow.dispute_reversed_cents),
      charge_count: Number(grossRow.charge_count),
      paying_customers: Number(grossRow.paying_customers),
      arpu_cents: arpuCents,
    },
    time_series: numifyRows(revenueTimeSeries, ['gross_cents', 'adjustment_cents', 'net_cents']),
    product_types: numifyRows(byProductType, ['charges', 'amount_cents']),
    unclassified_count: Number(unclassifiedRow.n),
    topup: {
      mar_cents: Number(marRow.mar_cents),
      repeat_rate: repeatRate,
      total_topup_customers: Number(repeatRow.total_topup_customers),
      repeat_customers: Number(repeatRow.repeat_customers),
    },
    churn: {
      rate: churnRate,
      canceled_this_month: Number(churnRow.canceled_this_month),
      active_at_start: Number(churnRow.active_at_start),
      month: monthStart.slice(0, 7),
    },
    ltv_cents: ltvCents,
    by_utm: numifyRows(byUtm, ['revenue_cents', 'customers', 'charges']),
    cohort_matrix: cohortMatrix,
  });
});

export const Route = createFileRoute('/api/sites/$id/analytics/revenue')({
  server: { handlers: allMethods(routeHandler) },
});
