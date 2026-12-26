// src/tests/analytics-overview-pageviews.pg.test.ts
//
// Guards the settled pageview rule (lib/metrics/definitions.ts, `pageviews`) on
// the surface that has no other test: GET /api/analytics/:siteId/overview.
//
// The rule: pageviews are pageview events received from the tracker, counted
// from page_views rows by `timestamp`. They are NOT SUM(sessions.page_count),
// which also rises on custom events. The seeded data separates the two
// definitions on purpose (sessions carrying more activity than page views), so
// these assertions fail if the old definition comes back:
//
//   1. the KPI equals the page_views rows in the window, not the activity sum;
//   2. the trend sums to the KPI on every branch (hourly, filtered day, and the
//      daily_stats branch the unfiltered 7d request takes);
//   3. a bucket holding pageviews but no session that started in it keeps its
//      pageviews instead of being dropped, which is what the old joined
//      aggregate did;
//   4. the daily_stats branch agrees with the row count, which is the
//      cross-source invariant that branch rests on.
//
// Requires ARCOPS_TEST_PG_URL (a throwaway Postgres); absent -> skips cleanly so
// plain `bun test` stays green. See src/tests/disposable-postgres.ts for why
// only an explicitly disposable database name is accepted.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from './disposable-postgres';
import { signSessionCookie } from './ba-session-cookie';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

function hoursAgo(hours: number): Date {
  return new Date(Date.now() - hours * HOUR_MS);
}

// Local (not UTC) so a session started 8 days ago is outside a 7-day window by
// any timezone reading, and its pageview 6 days ago is inside one.
function daysAgo(days: number): Date {
  return new Date(Date.now() - days * DAY_MS);
}

function utcDay(value: Date): string {
  return value.toISOString().slice(0, 10);
}

describePg('analytics overview pageviews (real Postgres)', () => {
  let sql: postgres.Sql;
  let appClient: postgres.Sql | undefined;
  let invokeOverview: ((query: Record<string, string>) => Promise<any>) | undefined;

  const orgId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  let siteId: number;

  // A: four pageviews, four activity events, inside the window.
  // B: one pageview but four activity events (three were custom events).
  // C: one pageview six days ago from a session that started eight days ago, so
  //    it is inside a 7-day pageview window but its session is not.
  const seededEvents7d = 4 + 1 + 1;
  const seededActivity7d = 4 + 4;
  const seededEvents24h = 4 + 1;

  beforeAll(async () => {
    process.env.DATABASE_URL = PG_URL!;
    process.env.DATABASE_URL_MIGRATE = PG_URL!;
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.BETTER_AUTH_URL ||= 'http://localhost';
    process.env.BETTER_AUTH_SECRET ||= 'x'.repeat(32);
    process.env.ORG_API_RATE_LIMIT_PER_MIN ||= '0';

    sql = postgres(PG_URL!, { max: 2 });
    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const dir = path.join(import.meta.dir, '../db/migrations');
    for (const file of readdirSync(dir)
      .filter((name) => name.endsWith('.sql'))
      .sort()) {
      const migration = readFileSync(path.join(dir, file), 'utf8');
      for (const statement of migration.split('--> statement-breakpoint')) {
        if (statement.trim()) await sql.unsafe(statement.trim());
      }
    }

    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${orgId}, 'Overview Pageviews Test', 'overview-pageviews-test', now())
    `;
    const [site] = await sql`
      INSERT INTO sites (domain, name, org_id)
      VALUES ('overview-pageviews.test', 'Overview Pageviews Site', ${orgId})
      RETURNING id
    `;
    siteId = site.id;

    // Session auth: one membership plus the active org makes the resolution
    // unambiguous, which is what withAuth requires.
    const token = `tok-${crypto.randomUUID()}`;
    await sql`
      INSERT INTO "user" (id, name, email)
      VALUES (${userId}, 'Overview Pageviews', ${`overview-${userId}@test.local`})
    `;
    await sql`
      INSERT INTO member (id, organization_id, user_id, role, created_at)
      VALUES (${`mem-${crypto.randomUUID()}`}, ${orgId}, ${userId}, 'owner', now())
    `;
    await sql`
      INSERT INTO session (id, expires_at, token, user_id, active_organization_id, created_at, updated_at)
      VALUES (${`sess-${crypto.randomUUID()}`}, ${new Date(Date.now() + DAY_MS)}, ${token}, ${userId}, ${orgId}, now(), now())
    `;

    const signed = await signSessionCookie(token, process.env.BETTER_AUTH_SECRET!);
    const cookie = `arcops.session_token=${signed}`;

    async function seedSession(opts: {
      startedAt: Date;
      visitorId: string;
      pageCount: number;
      pageviews: { at: Date; count: number };
    }) {
      const sessionId = `se-${crypto.randomUUID()}`;
      await sql`
        INSERT INTO sessions (id, site_id, visitor_id, started_at, last_activity, page_count, is_bounce, duration)
        VALUES (${sessionId}, ${siteId}, ${opts.visitorId}, ${opts.startedAt}, ${opts.startedAt},
                ${opts.pageCount}, false, 60)
      `;
      for (let i = 0; i < opts.pageviews.count; i += 1) {
        await sql`
          INSERT INTO page_views (site_id, session_id, visitor_id, pathname, timestamp)
          VALUES (${siteId}, ${sessionId}, ${opts.visitorId}, '/', ${opts.pageviews.at})
        `;
      }
      return sessionId;
    }

    await seedSession({
      startedAt: hoursAgo(2),
      visitorId: 'visitor-a',
      pageCount: 4,
      pageviews: { at: hoursAgo(2), count: 4 },
    });
    await seedSession({
      startedAt: hoursAgo(1),
      visitorId: 'visitor-b',
      pageCount: 4,
      pageviews: { at: hoursAgo(1), count: 1 },
    });
    await seedSession({
      startedAt: daysAgo(8),
      visitorId: 'visitor-c',
      pageCount: 3,
      pageviews: { at: daysAgo(6), count: 1 },
    });

    // daily_stats as ingest maintains it: one pageview event per row, sessions
    // and visitors on the day the session started (visitor-c's session predates
    // this table's rows, so its day carries pageviews only).
    await sql`
      INSERT INTO daily_stats (site_id, date, page_views, sessions, visitors)
      VALUES (${siteId}, ${utcDay(new Date())}, 5, 2, 2)
    `;
    await sql`
      INSERT INTO daily_stats (site_id, date, page_views, sessions, visitors)
      VALUES (${siteId}, ${utcDay(daysAgo(6))}, 1, 0, 0)
    `;

    const overviewModule: any = await import('@/routes/api/analytics/$siteId/overview');
    const handlers = overviewModule.Route?.options?.server?.handlers;
    if (!handlers?.GET) throw new Error('overview route exposes no GET handler');

    invokeOverview = async (query: Record<string, string>) => {
      const search = new URLSearchParams(query).toString();
      const request = new Request(`http://localhost/api/analytics/${siteId}/overview?${search}`, {
        method: 'GET',
        headers: { cookie },
      });
      const response: Response = await handlers.GET({
        request,
        params: { siteId: String(siteId) },
      });
      expect(response.status, `overview ${search} status`).toBe(200);
      return response.json();
    };

    const client = await import('@/db/client');
    appClient = (client.db as any).$client;
  }, 60_000);

  afterAll(async () => {
    const closing = Promise.allSettled([appClient?.end({ timeout: 2 }), sql?.end({ timeout: 2 })]);
    await Promise.race([closing, new Promise((resolve) => setTimeout(resolve, 5_000))]);
  }, 10_000);

  function trendPageviews(payload: any): number {
    return (payload.timeSeries as any[]).reduce(
      (total, row) => total + Number(row.page_views ?? 0),
      0,
    );
  }

  test('the 7d KPI counts pageview events, not session activity', async () => {
    const payload = await invokeOverview!({ period: '7d' });
    expect(payload.current.pageViews).toBe(seededEvents7d);
    // Discriminating: the old definition (SUM of session activity) reads higher
    // on this data, so this assertion cannot pass under both definitions.
    expect(payload.current.pageViews).not.toBe(seededActivity7d);
    expect(seededActivity7d).toBeGreaterThan(seededEvents7d);
  });

  test('an empty previous window reports no comparison instead of a fabricated 100%', async () => {
    // The fixture puts visitor-c's session eight days back but its only pageview
    // six days back, so for 7d the earlier window (14d..7d) holds a session and no
    // pageviews at all. Pageviews therefore have nothing to be compared against:
    // the route used to answer 100 here, which the dashboard printed as
    // "+100.0% vs previous period" — a measurement that was never taken.
    const payload = await invokeOverview!({ period: '7d' });
    expect(payload.current.pageViews).toBeGreaterThan(0);
    expect(payload.changes.pageViews).toBeNull();
    // Discriminating: the old answer was exactly 100.
    expect(payload.changes.pageViews).not.toBe(100);
    // The sessions comparison is real, because that earlier session exists: this
    // is not "every change is null now".
    expect(typeof payload.changes.sessions).toBe('number');
  });

  test('the unfiltered 7d trend reads daily_stats and still sums to the KPI', async () => {
    const payload = await invokeOverview!({ period: '7d' });
    // This branch serves the trend straight from daily_stats, so the assertion
    // pins the cross-source invariant that branch depends on: the rollup and the
    // page_views rows agree for the same window.
    expect(payload.granularity).toBe('day');
    expect(trendPageviews(payload)).toBe(payload.current.pageViews);
  });

  test('the hourly trend sums to the KPI', async () => {
    const payload = await invokeOverview!({ period: '24h' });
    expect(payload.granularity).toBe('hour');
    expect(payload.current.pageViews).toBe(seededEvents24h);
    expect(trendPageviews(payload)).toBe(payload.current.pageViews);
  });

  test('a filtered trend keeps a pageview bucket whose session started outside the window', async () => {
    // The Direct filter matches all three seeded sessions, so visitor-c's
    // pageview from six days ago is inside the pageview window while its session
    // started eight days ago: the bucket must still appear, with zero sessions.
    const payload = await invokeOverview!({ period: '7d', channel: 'Direct' });
    expect(payload.current.pageViews).toBe(seededEvents7d);
    expect(trendPageviews(payload)).toBe(payload.current.pageViews);

    const pageviewOnly = (payload.timeSeries as any[]).filter(
      (row) => Number(row.page_views) > 0 && Number(row.sessions) === 0,
    );
    expect(pageviewOnly.length).toBe(1);
    expect(Number(pageviewOnly[0].page_views)).toBe(1);
  });
});
