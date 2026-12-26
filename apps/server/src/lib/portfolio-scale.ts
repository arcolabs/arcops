// Shared zero-dependency composite scale scoring and sorting helpers for
// Portfolio Pulse (`portfolio-overview.ts` backend default and
// `overview-view-state.ts` client sort switcher).

export const PORTFOLIO_SORT_MODES = ['scale', 'revenue', 'traffic', 'attention'] as const;

export type PortfolioSortMode = (typeof PORTFOLIO_SORT_MODES)[number];

export function parseOverviewSort(value: unknown): PortfolioSortMode | undefined {
  return typeof value === 'string' && PORTFOLIO_SORT_MODES.includes(value as PortfolioSortMode)
    ? (value as PortfolioSortMode)
    : undefined;
}

export type PortfolioScaleMetrics = {
  name: string;
  net_revenue_30d_cents: number;
  mrr_cents: number;
  charge_count_30d?: number;
  visitors_7d: number;
  pageviews_7d?: number;
  gsc_clicks_30d: number;
  gsc_impressions_30d: number;
  open_threads: number;
  unread_threads: number;
  pending_approvals: number;
  open_issues_count: number;
  critical_issues_count: number;
};

const SCALE_SCORE_TIE_EPSILON = 1e-9;

function compareNamesAsc(a: PortfolioScaleMetrics, b: PortfolioScaleMetrics): number {
  return a.name.localeCompare(b.name, 'en-US', { sensitivity: 'base' });
}

/**
 * Log-weighted composite business scale score combining:
 * - cash flow (~55%): max(30d net revenue, MRR) in USD
 * - traffic & search (~30%): 7d visitors, 30d GSC clicks, light impressions weight
 * - operational activity (~15%): open inbox threads
 */
export function computePortfolioScaleScore(p: PortfolioScaleMetrics): number {
  const revenueUsd = Math.max(0, p.net_revenue_30d_cents, p.mrr_cents) / 100;
  const visitors7d = Math.max(0, p.visitors_7d);
  const clicks30d = Math.max(0, p.gsc_clicks_30d);
  const impr30d = Math.max(0, p.gsc_impressions_30d);
  const openThreads = Math.max(0, p.open_threads);

  const revenueScore = Math.log10(1 + revenueUsd);
  const trafficScore =
    0.55 * Math.log10(1 + visitors7d) +
    0.35 * Math.log10(1 + clicks30d) +
    0.1 * Math.log10(1 + impr30d / 100);
  const inboxScore = Math.log10(1 + openThreads);

  return 0.55 * revenueScore + 0.3 * trafficScore + 0.15 * inboxScore;
}

export function sortPortfolioProductsByMode<T extends PortfolioScaleMetrics>(
  products: readonly T[],
  mode: PortfolioSortMode = 'scale',
): T[] {
  const scored = products.map((product) => ({
    product,
    scaleScore: computePortfolioScaleScore(product),
  }));

  scored.sort((a, b) => {
    const pa = a.product;
    const pb = b.product;

    if (mode === 'revenue') {
      const aMaxRev = Math.max(pa.net_revenue_30d_cents, pa.mrr_cents);
      const bMaxRev = Math.max(pb.net_revenue_30d_cents, pb.mrr_cents);
      if (bMaxRev !== aMaxRev) return bMaxRev - aMaxRev;
      if (pb.net_revenue_30d_cents !== pa.net_revenue_30d_cents) {
        return pb.net_revenue_30d_cents - pa.net_revenue_30d_cents;
      }
      const aCharges = pa.charge_count_30d ?? 0;
      const bCharges = pb.charge_count_30d ?? 0;
      if (bCharges !== aCharges) return bCharges - aCharges;
      if (Math.abs(b.scaleScore - a.scaleScore) > SCALE_SCORE_TIE_EPSILON) {
        return b.scaleScore - a.scaleScore;
      }
      return compareNamesAsc(pa, pb);
    }

    if (mode === 'traffic') {
      if (pb.visitors_7d !== pa.visitors_7d) return pb.visitors_7d - pa.visitors_7d;
      if (pb.gsc_clicks_30d !== pa.gsc_clicks_30d) return pb.gsc_clicks_30d - pa.gsc_clicks_30d;
      if (pb.gsc_impressions_30d !== pa.gsc_impressions_30d) {
        return pb.gsc_impressions_30d - pa.gsc_impressions_30d;
      }
      const aPv = pa.pageviews_7d ?? 0;
      const bPv = pb.pageviews_7d ?? 0;
      if (bPv !== aPv) return bPv - aPv;
      if (Math.abs(b.scaleScore - a.scaleScore) > SCALE_SCORE_TIE_EPSILON) {
        return b.scaleScore - a.scaleScore;
      }
      return compareNamesAsc(pa, pb);
    }

    if (mode === 'attention') {
      if (pb.critical_issues_count !== pa.critical_issues_count) {
        return pb.critical_issues_count - pa.critical_issues_count;
      }
      if (pb.open_issues_count !== pa.open_issues_count) {
        return pb.open_issues_count - pa.open_issues_count;
      }
      if (pb.pending_approvals !== pa.pending_approvals) {
        return pb.pending_approvals - pa.pending_approvals;
      }
      if (pb.unread_threads !== pa.unread_threads) return pb.unread_threads - pa.unread_threads;
      if (pb.open_threads !== pa.open_threads) return pb.open_threads - pa.open_threads;
      if (Math.abs(b.scaleScore - a.scaleScore) > SCALE_SCORE_TIE_EPSILON) {
        return b.scaleScore - a.scaleScore;
      }
      return compareNamesAsc(pa, pb);
    }

    // Default: 'scale'
    if (Math.abs(b.scaleScore - a.scaleScore) > SCALE_SCORE_TIE_EPSILON) {
      return b.scaleScore - a.scaleScore;
    }
    if (pb.net_revenue_30d_cents !== pa.net_revenue_30d_cents) {
      return pb.net_revenue_30d_cents - pa.net_revenue_30d_cents;
    }
    if (pb.mrr_cents !== pa.mrr_cents) return pb.mrr_cents - pa.mrr_cents;
    if (pb.visitors_7d !== pa.visitors_7d) return pb.visitors_7d - pa.visitors_7d;
    if (pb.gsc_clicks_30d !== pa.gsc_clicks_30d) return pb.gsc_clicks_30d - pa.gsc_clicks_30d;
    if (pb.open_threads !== pa.open_threads) return pb.open_threads - pa.open_threads;
    return compareNamesAsc(pa, pb);
  });

  return scored.map((entry) => entry.product);
}
