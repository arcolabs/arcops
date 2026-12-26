import { db } from './db';
import { pageViews, users, sites, sessions, stripeCharges, dailyStats } from '@/db/schema';
import { lt, sql } from 'drizzle-orm';

// Deleting a pageview row removes it from every pageview number: the rule in
// lib/metrics/definitions.ts counts page_views rows, so a range that reaches
// back past the retention window will report fewer pageviews than sessions
// (sessions are never purged). If this ever gets scheduled, either raise the
// Analytics range floor to the retention, or move historical pageviews onto a
// rollup that survives the purge (daily_stats.page_views is one) rather than
// letting old ranges quietly read zero.
export async function purgeOldPageViews(daysToKeep = 90) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - daysToKeep);

  const result = await db.delete(pageViews).where(lt(pageViews.timestamp, cutoff));
  return { deleted: Number((result as any).count ?? 0) };
}

export async function getTableCounts() {
  const countOf = async (table: any): Promise<number> => {
    const [row] = await db.select({ count: sql<number>`COUNT(*)` }).from(table);
    return Number(row?.count ?? 0);
  };

  return {
    users: await countOf(users),
    sites: await countOf(sites),
    sessions: await countOf(sessions),
    page_views: await countOf(pageViews),
    stripe_charges: await countOf(stripeCharges),
    daily_stats: await countOf(dailyStats),
  };
}
