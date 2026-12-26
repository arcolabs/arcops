import { sql } from 'drizzle-orm';

/**
 * Adaptive time-series granularity. Daily points stop being readable (and
 * meaningful) beyond ~6 weeks on a dashboard-width chart, so longer ranges
 * aggregate into week / month buckets. Counts and sums (sessions, pageviews,
 * revenue) are additive and stay exact; unique visitors are re-computed with
 * COUNT(DISTINCT …) per bucket — never summed across daily uniques.
 *
 * Kept in a side-effect-free module (no db import) so it stays unit-testable.
 */
export type TrendGranularity = 'day' | 'week' | 'month';

export function trendGranularity(range: { from: string; to: string }): TrendGranularity {
  const from = Date.parse(`${range.from}T00:00:00Z`);
  const to = Date.parse(`${range.to}T00:00:00Z`);
  const days = Math.round((to - from) / 86_400_000) + 1;
  if (days <= 45) return 'day';
  if (days <= 186) return 'week';
  return 'month';
}

/**
 * Bucket label expression for a timestamp column, always rendering the bucket's
 * first day as YYYY-MM-DD so the frontend date formatters keep working.
 */
export function trendBucketSql(column: ReturnType<typeof sql>, granularity: TrendGranularity) {
  if (granularity === 'month') return sql`to_char(date_trunc('month', ${column}), 'YYYY-MM-01')`;
  if (granularity === 'week') return sql`to_char(date_trunc('week', ${column}), 'YYYY-MM-DD')`;
  return sql`to_char(${column}, 'YYYY-MM-DD')`;
}
