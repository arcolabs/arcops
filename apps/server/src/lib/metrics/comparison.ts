/**
 * What a "vs previous period" number is allowed to say.
 *
 * This lives outside `lib/analytics.ts` for the same reason the metric
 * definitions live outside the queries that use them: `analytics.ts` imports the
 * database client, so anything defined there can only be tested against a live
 * database. The rule below is the part worth pinning in a fast test, because it
 * decides whether a panel shows a measurement or a fabrication.
 *
 * Percent change from one period to the next, or `null` when the comparison
 * carries no information.
 *
 * A previous period of zero has no percent change: going from 0 to 12 is a first
 * reading, not "+100%". The overview route used to answer 100 for that case, so
 * the dashboard printed a measured-looking "+100.0% vs previous period" whenever
 * the earlier window was empty — which is exactly the situation where a reader
 * cannot tell a real doubling from an empty baseline. Zero to zero really is
 * flat, so that case stays 0.
 */
export function percentChange(current: number, previous: number): number | null {
  if (!Number.isFinite(current) || !Number.isFinite(previous)) return null;
  if (previous === 0) return current === 0 ? 0 : null;
  return ((current - previous) / previous) * 100;
}
