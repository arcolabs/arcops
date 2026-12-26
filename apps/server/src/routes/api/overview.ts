import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { withTenant } from '@/lib/db/tenant';

// Portfolio snapshot: one row per non-archived site + cross-site totals.
// The heavy lifting (derived metrics) happens inside a handful of
// portfolio-scoped SQL statements that filter by `site_id = ANY(...)` so we
// touch each table exactly once, not N times per site. Success target is
// < 1s across 10 sites with a year of data.
//
// Tenant-scoped (P1 §6.2): every statement runs through TenantDB — sites are
// filtered by the request's org, and each org-level aggregate INNER JOINs
// sites with the org constraint, so the site-id list can never widen the
// tenant boundary.
//
// Cross-site customer dedup uses the sha256(lower(email)) hash that PR2
// writes on stripe_customers — raw email stays within each site's row,
// only the hash crosses the site boundary, so we can tell "same human
// across three SaaS properties" without leaking PII between products.

function monthBoundsUtc(): { start: string; end: string; label: string } {
  const now = new Date();
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0, 23, 59, 59));
  return {
    start: start.toISOString(),
    end: end.toISOString(),
    label: start.toISOString().slice(0, 7),
  };
}

// Exported pre-auth so the fail-closed tenant boundary is unit-testable
// through the real runNextHandler shim with a mocked db (simulates a pre-M2
// schema-missing deployment). Auth (withAuthOrToken) is orthogonal to the
// tenant boundary and is exercised separately.
export async function overviewHandler(req: any, res: any) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  return withTenant(req, res, async (tdb) => {
    const startedAt = performance.now();
    const month = monthBoundsUtc();

    const siteList = await tdb.overviewSites();

    if (siteList.length === 0) {
      res.setHeader('Server-Timing', `db;dur=${(performance.now() - startedAt).toFixed(1)}`);
      return res.status(200).json({
        sites: [],
        totals: emptyTotals(),
        month: month.label,
      });
    }

    const siteIds = siteList.map((s) => s.id);

    const [mrrAggRows, mtdAggRows, refundAggRows, churnAggRows] = await Promise.all([
      tdb.mrrBySite(siteIds),
      tdb.mtdChargesBySite(siteIds, month.start, month.end),
      tdb.mtdRefundsBySite(siteIds, month.start, month.end),
      tdb.churnBySite(siteIds, month.start, month.end),
    ]);
    const mrrBySite: Record<number, any> = Object.fromEntries(
      mrrAggRows.map((r) => [r.site_id, r]),
    );

    const mtdBySite: Record<number, any> = Object.fromEntries(
      mtdAggRows.map((r) => [r.site_id, r]),
    );

    const refundBySite: Record<number, any> = Object.fromEntries(
      refundAggRows.map((r) => [r.site_id, r]),
    );

    // Monthly churn: active at month start vs canceled this month.
    const churnBySite: Record<number, any> = Object.fromEntries(
      churnAggRows.map((r) => [r.site_id, r]),
    );

    const [unclassifiedAggRows, activeCustomerRows] = await Promise.all([
      tdb.unclassifiedChargesBySite(siteIds),
      // Cross-site active-customer dedup via email_hash.
      tdb.activeCustomerKeys(siteIds),
    ]);
    const unclassifiedBySite: Record<number, number> = Object.fromEntries(
      unclassifiedAggRows.map((r) => [r.site_id, Number(r.n)]),
    );

    const dedupKeys = new Set<string>();
    for (const r of activeCustomerRows) {
      dedupKeys.add(r.email_hash ? 'h:' + r.email_hash : `i:${r.site_id}:${r.stripe_customer_id}`);
    }

    const perSite = siteList.map((s) => {
      const m = mrrBySite[s.id] ?? {
        committed_cents: 0,
        past_due_cents: 0,
        trialing_cents: 0,
        active_subs: 0,
      };
      const mtd = mtdBySite[s.id] ?? { gross_cents: 0, charge_count: 0 };
      const r = refundBySite[s.id] ?? {
        refund_cents: 0,
        dispute_withdrawn_cents: 0,
        dispute_reversed_cents: 0,
      };
      const net_cents =
        Number(mtd.gross_cents) -
        Number(r.refund_cents) -
        Number(r.dispute_withdrawn_cents) +
        Number(r.dispute_reversed_cents);
      const ch = churnBySite[s.id] ?? { active_at_start: 0, canceled_this_month: 0 };
      const churn_rate =
        Number(ch.active_at_start) > 0
          ? Number(ch.canceled_this_month) / Number(ch.active_at_start)
          : 0;
      return {
        id: s.id,
        name: s.name,
        domain: s.domain,
        has_stripe: !!s.has_stripe,
        backfill_status: s.stripe_backfill_status,
        backfill_progress: s.stripe_backfill_progress || 0,
        last_reconciled_at: s.stripe_last_reconciled_at,
        mrr_committed_cents: Number(m.committed_cents),
        mrr_past_due_cents: Number(m.past_due_cents),
        mrr_trialing_cents: Number(m.trialing_cents),
        active_subs: Number(m.active_subs),
        mtd_gross_cents: Number(mtd.gross_cents),
        mtd_net_cents: net_cents,
        mtd_charge_count: Number(mtd.charge_count),
        churn_rate,
        unclassified: unclassifiedBySite[s.id] || 0,
      };
    });

    const totals = perSite.reduce((acc, s) => {
      acc.mrr_committed_cents += s.mrr_committed_cents;
      acc.mrr_past_due_cents += s.mrr_past_due_cents;
      acc.mrr_trialing_cents += s.mrr_trialing_cents;
      acc.mtd_net_cents += s.mtd_net_cents;
      acc.mtd_gross_cents += s.mtd_gross_cents;
      acc.active_subs += s.active_subs;
      acc.unclassified += s.unclassified;
      if (s.backfill_status === 'running' || s.backfill_status === 'pending')
        acc.backfill_in_progress += 1;
      if (s.backfill_status === 'failed') acc.backfill_failed += 1;
      return acc;
    }, emptyTotals());
    totals.arr_cents = totals.mrr_committed_cents * 12;
    totals.active_customers_deduped = dedupKeys.size;

    res.setHeader('Server-Timing', `db;dur=${(performance.now() - startedAt).toFixed(1)}`);
    res.status(200).json({ sites: perSite, totals, month: month.label });
  });
}

const routeHandler = withAuthOrToken(overviewHandler);

function emptyTotals() {
  return {
    mrr_committed_cents: 0,
    mrr_past_due_cents: 0,
    mrr_trialing_cents: 0,
    arr_cents: 0,
    mtd_gross_cents: 0,
    mtd_net_cents: 0,
    active_subs: 0,
    active_customers_deduped: 0,
    unclassified: 0,
    backfill_in_progress: 0,
    backfill_failed: 0,
  };
}

export const Route = createFileRoute('/api/overview')({
  server: { handlers: allMethods(routeHandler) },
});
