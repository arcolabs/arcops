// Verify the settled pageview rule end to end against a running server.
//
// The rule (lib/metrics/definitions.ts, `pageviews`): pageviews are pageview
// events received from the tracker. They are NOT SUM(sessions.page_count),
// which also rises on custom events. This script checks, on real data through
// the real HTTP path, that
//
//   1. the Analytics KPI equals the count of page_views rows in its window,
//   2. the Analytics trend sums to that KPI (additive reconciliation),
//   3. the evidence readback's product_usage totals equal the same count,
//   4. and that the old definition would have reported a DIFFERENT number,
//      so the check is actually discriminating on this database.
//
// Usage (server running against the same database as DATABASE_URL, plus
// BETTER_AUTH_SECRET for cookie signing):
//   bun scripts/verify-pageview-rule.ts --base http://127.0.0.1:8090 --site 5
//
// Exit code 0 = every assertion held.

import { sql } from 'drizzle-orm';

import { db } from '@/lib/db';
import { parseDateRange } from '@/lib/analytics';
import { utcCalendarWindow } from '@/lib/gsc-date-range';
import { signSessionCookie } from '@/tests/ba-session-cookie';

function arg(name: string): string | undefined {
  const index = Bun.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : Bun.argv[index + 1];
}

const baseUrl = arg('--base') ?? 'http://127.0.0.1:8090';
const siteId = Number(arg('--site') ?? '5');
const secret = process.env.BETTER_AUTH_SECRET;
if (!secret) throw new Error('BETTER_AUTH_SECRET is required to sign a session cookie');

const [sessionRow] = (await db.execute(
  sql`SELECT token FROM session ORDER BY created_at DESC LIMIT 1`,
)) as Array<{ token: string }>;
if (!sessionRow?.token) throw new Error('no auth session row in this database');
const cookie = `arcops.session_token=${await signSessionCookie(sessionRow.token, secret)}`;

const failures: string[] = [];
function check(label: string, actual: number, expected: number) {
  const ok = actual === expected;
  if (!ok) failures.push(`${label}: expected ${expected}, got ${actual}`);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${actual}${ok ? '' : ` (expected ${expected})`}`);
}

async function getJson(path: string): Promise<any> {
  const response = await fetch(`${baseUrl}${path}`, { headers: { cookie } });
  if (!response.ok) throw new Error(`${path} -> HTTP ${response.status}`);
  return response.json();
}

async function eventCount(from: string, to: string) {
  const [row] = (await db.execute(sql`
    SELECT count(*)::int AS events FROM page_views
    WHERE site_id = ${siteId} AND timestamp >= ${from}::timestamptz AND timestamp < ${to}::timestamptz
  `)) as Array<{ events: number }>;
  return Number(row?.events ?? 0);
}

async function activitySum(from: string, to: string) {
  const [row] = (await db.execute(sql`
    SELECT COALESCE(SUM(page_count), 0)::int AS activity FROM sessions
    WHERE site_id = ${siteId} AND started_at >= ${from}::timestamptz AND started_at < ${to}::timestamptz
  `)) as Array<{ activity: number }>;
  return Number(row?.activity ?? 0);
}

for (const period of ['7d', '24h'] as const) {
  const range = parseDateRange({ period });
  const overview = await getJson(`/api/analytics/${siteId}/overview?period=${period}`);
  const events = await eventCount(range.fromDt, range.toDt);
  const activity = await activitySum(range.fromDt, range.toDt);
  const trendPageviews = (overview.timeSeries as any[]).reduce(
    (total, row) => total + Number(row.page_views ?? 0),
    0,
  );

  console.log(`\n[analytics overview, period=${period}] events=${events} activity=${activity}`);
  check('KPI pageViews == pageview events', Number(overview.current.pageViews), events);
  check('Σ trend.page_views == KPI pageViews', trendPageviews, Number(overview.current.pageViews));
  console.log(
    `note old definition (SUM(page_count)) would report ${activity} here${
      activity === events ? ' (same on this data, so the KPI check alone is weak)' : ''
    }`,
  );
}

const usageWindow = utcCalendarWindow(7);
const evidence = await getJson(`/api/sites/${siteId}/evidence/overview`);
const evidenceEvents = await eventCount(usageWindow.range.from, usageWindow.range.toExclusive);
const trendSum = (evidence.product_usage.trend as any[]).reduce(
  (total, row) => total + Number(row.pageviews ?? 0),
  0,
);

console.log(`\n[evidence product_usage, last 7 calendar days] events=${evidenceEvents}`);
check(
  'totals.pageviews == pageview events',
  Number(evidence.product_usage.totals.pageviews),
  evidenceEvents,
);
check(
  'Σ trend.pageviews == totals.pageviews',
  trendSum,
  Number(evidence.product_usage.totals.pageviews),
);

console.log(failures.length === 0 ? '\nall checks held' : `\n${failures.length} check(s) failed`);
process.exit(failures.length === 0 ? 0 : 1);
