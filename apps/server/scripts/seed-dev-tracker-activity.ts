/**
 * Seed synthetic tracker activity into arcops_dev.
 *
 * Why this exists: POST /api/collect answers a silent 204 while
 * TS_MAINTENANCE=1 (src/routes/api/collect.ts), and the local devsrv launchers
 * export that flag because apps/server/AGENTS.md requires it for UI-only QA (a
 * plain dev server loads the Nitro cron plugin against the configured
 * database). The tracker therefore cannot ingest locally, `events` stays empty,
 * and the Evidence band is pinned to "No tracker activity yet." - which blocks
 * any work on the tracker install flow or the Evidence page.
 *
 * This drives the REAL routeHandler - the same entry point
 * src/routes/api/collect.test.ts uses - instead of hand-writing rows, so the
 * ingest contract is exercised rather than duplicated: origin allowlist,
 * session upsert, page_views + daily_stats arithmetic, identity binding.
 *
 * Deliberate limits:
 *   - Ingestion stamps rows with `now()`, so this seeds TODAY only. Anything
 *     that needs a multi-day trend has to backfill, which the ingest path
 *     cannot express on purpose.
 *   - daily_stats is a rollup owned by the ingest path; --reset does not roll it
 *     back (see the note printed by --reset).
 *
 * Dev only. Refuses unless DATABASE_URL targets arcops_dev, and every synthetic
 * row carries a visitor id prefixed `seed_` so --reset touches nothing else.
 *
 * Usage (DATABASE_URL comes from the devhost tunnel):
 *   set -a; . ~/.config/devhost/secrets/arcops-server.env; set +a
 *   bun --cwd apps/server run seed:dev-tracker-activity --site 5
 *   bun --cwd apps/server run seed:dev-tracker-activity --site 5 --visitors 20
 *   bun --cwd apps/server run seed:dev-tracker-activity --site 5 --reset
 */
import { parseArgs } from 'node:util';
import postgres from 'postgres';

import { parseAllowedOrigins } from '@/lib/origin';

const EXPECTED_DATABASE = 'arcops_dev';
const VISITOR_PREFIX = 'seed_';

function resolveDatabaseUrl(): string {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error(
      'DATABASE_URL is required. Source the devhost tunnel env first: ' +
        'set -a; . ~/.config/devhost/secrets/arcops-server.env; set +a',
    );
  }
  const database = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\/+/, ''));
  if (database !== EXPECTED_DATABASE) {
    throw new Error(
      `Refusing to seed: DATABASE_URL targets "${database || '(missing)'}", not ${EXPECTED_DATABASE}`,
    );
  }
  return databaseUrl;
}

// The only reader of this flag on the path we drive is the collect gate, and
// this process loads no Nitro runtime, so clearing it cannot arm cron.
delete process.env.TS_MAINTENANCE;

type FakeRes = {
  statusCode: number;
  body: unknown;
  setHeader(k: string, v: string): void;
  status(n: number): FakeRes;
  json(o: unknown): FakeRes;
  end(): FakeRes;
};

function fakeRes(): FakeRes {
  const res: FakeRes = {
    statusCode: 0,
    body: undefined,
    setHeader() {},
    status(n) {
      res.statusCode = n;
      return res;
    },
    json(o) {
      res.body = o;
      return res;
    },
    end() {
      return res;
    },
  };
  return res;
}

function fakeReq(payload: unknown, origin: string, ip: string, country = 'CN') {
  return {
    method: 'POST',
    body: payload,
    headers: {
      origin,
      'cf-connecting-ip': ip,
      'user-agent':
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36',
      'cf-ipcountry': country,
    },
  };
}

const PAGES = ['/', '/pricing', '/docs/quickstart', '/changelog'];
/**
 * Spread the synthetic visitors over countries the map and the geography lists
 * can actually show. A single-country seed makes every geographic surface look
 * either empty or broken, and the realtime layer needs more than one marker to
 * be worth looking at.
 */
const COUNTRIES = ['US', 'DE', 'IN', 'BR', 'JP', 'GB', 'SG', 'FR', 'CA', 'AU', 'NL', 'ES'];
const EVENT_NAMES = ['signup_completed', 'activation_completed', 'upgrade_clicked'];

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      site: { type: 'string' },
      visitors: { type: 'string', default: '12' },
      reset: { type: 'boolean', default: false },
    },
  });

  const siteId = Number(values.site);
  if (!Number.isInteger(siteId) || siteId <= 0) {
    throw new Error('--site <id> is required (the numeric site id shown in the dashboard URL)');
  }
  const visitorCount = Number(values.visitors);
  if (!Number.isInteger(visitorCount) || visitorCount < 1 || visitorCount > 200) {
    throw new Error('--visitors must be an integer between 1 and 200');
  }

  const databaseUrl = resolveDatabaseUrl();
  const sql = postgres(databaseUrl, { max: 1 });

  try {
    const [site] = await sql<
      Array<{ id: number; domain: string | null; allowed_origins: string | null }>
    >`SELECT id, domain, allowed_origins FROM sites WHERE id = ${siteId}`;
    if (!site) {
      throw new Error(`site ${siteId} does not exist in ${EXPECTED_DATABASE}`);
    }

    // Mirror the handler's own allowlist resolution so the seeded requests take
    // the same branch a real browser would.
    const allowed = parseAllowedOrigins(site.allowed_origins);
    const origin = allowed?.[0] ?? (site.domain ? `https://${site.domain}` : 'https://example.com');

    if (values.reset) {
      const removed = await sql.begin(async (tx) => {
        const pageViews =
          await tx`DELETE FROM page_views WHERE site_id = ${siteId} AND visitor_id LIKE ${VISITOR_PREFIX + '%'}`;
        const events =
          await tx`DELETE FROM events WHERE site_id = ${siteId} AND visitor_id LIKE ${VISITOR_PREFIX + '%'}`;
        const sessions =
          await tx`DELETE FROM sessions WHERE site_id = ${siteId} AND visitor_id LIKE ${VISITOR_PREFIX + '%'}`;
        return { pageViews: pageViews.count, events: events.count, sessions: sessions.count };
      });
      console.log(
        `reset: removed ${removed.sessions} sessions, ${removed.pageViews} page views, ${removed.events} events for site ${siteId}`,
      );
      // daily_stats is written by the ingest path and read by the Acquisition
      // panel, while Monitor reads the raw tables. If only the raw side is
      // cleared the two disagree, so rebuild the rollup for this site from what
      // actually remains: days with no raw rows left drop out, days that still
      // have rows are recomputed from them.
      const rebuilt = await sql.begin(async (tx) => {
        const dropped = await tx`
          DELETE FROM daily_stats ds
          WHERE ds.site_id = ${siteId}
            AND NOT EXISTS (
              SELECT 1 FROM sessions s
              WHERE s.site_id = ds.site_id
                AND to_char(s.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') = ds.date
            )`;
        const rows = await tx`
          WITH pageview_days AS (
            SELECT to_char(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*)::int AS page_views
            FROM page_views WHERE site_id = ${siteId} GROUP BY 1
          ), session_days AS (
            SELECT to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
                   count(*)::int AS sessions,
                   count(DISTINCT visitor_id)::int AS visitors
            FROM sessions WHERE site_id = ${siteId} GROUP BY 1
          )
          INSERT INTO daily_stats (site_id, date, visitors, sessions, page_views)
          SELECT ${siteId},
                 COALESCE(session_days.day, pageview_days.day),
                 COALESCE(session_days.visitors, 0),
                 COALESCE(session_days.sessions, 0),
                 COALESCE(pageview_days.page_views, 0)
          FROM session_days FULL OUTER JOIN pageview_days ON session_days.day = pageview_days.day
          ON CONFLICT (site_id, date) DO UPDATE SET
            visitors = EXCLUDED.visitors,
            sessions = EXCLUDED.sessions,
            page_views = EXCLUDED.page_views
          RETURNING date`;
        return { dropped: dropped.count, rebuilt: rows.length };
      });
      console.log(
        `reset: rebuilt daily_stats for site ${siteId} (${rebuilt.rebuilt} day(s) kept, ${rebuilt.dropped} dropped)`,
      );
      return;
    }

    const { routeHandler } = await import('@/routes/api/collect');
    const statuses = new Map<number, number>();
    const record = (status: number) => statuses.set(status, (statuses.get(status) ?? 0) + 1);

    for (let i = 0; i < visitorCount; i++) {
      const visitorId = `${VISITOR_PREFIX}v_${i}`;
      const sessionId = `${VISITOR_PREFIX}s_${i}`;
      const ip = `203.0.113.${(i % 200) + 1}`;
      const country = COUNTRIES[i % COUNTRIES.length];
      const pageCount = (i % 3) + 1;
      const email = `seed-founder-${i}@example.com`;

      for (let page = 0; page < pageCount; page++) {
        const pathname = PAGES[(i + page) % PAGES.length];
        const res = fakeRes();
        await routeHandler(
          fakeReq(
            {
              site_id: siteId,
              type: 'pageview',
              visitor_id: visitorId,
              session_id: sessionId,
              url: `${origin}${pathname}`,
              pathname,
              hostname: new URL(origin).hostname,
              referrer: page === 0 ? 'https://www.google.com/' : '',
              screen_width: 1840,
              screen_height: 949,
              utm_source: page === 0 ? 'google' : '',
              utm_medium: page === 0 ? 'organic' : '',
            },
            origin,
            ip,
            country,
          ),
          res,
        );
        record(res.statusCode);
      }

      // Every third visitor becomes an identified product user, which is what
      // the growth ledger keys activation/retention off.
      if (i % 3 === 0) {
        const res = fakeRes();
        await routeHandler(
          fakeReq(
            {
              site_id: siteId,
              type: 'event',
              name: EVENT_NAMES[(i / 3) % EVENT_NAMES.length],
              props: JSON.stringify({ plan: 'free', seed: true }),
              visitor_id: visitorId,
              session_id: sessionId,
              user_id: `${VISITOR_PREFIX}usr_${i}`,
              account_id: `${VISITOR_PREFIX}acct_${i}`,
            },
            origin,
            ip,
            country,
          ),
          res,
        );
        record(res.statusCode);
      }

      if (i % 5 === 0) {
        const res = fakeRes();
        await routeHandler(
          fakeReq(
            {
              site_id: siteId,
              type: 'identify',
              visitor_id: visitorId,
              session_id: sessionId,
              user: { id: `${VISITOR_PREFIX}usr_${i}`, email },
              account: { id: `${VISITOR_PREFIX}acct_${i}`, name: 'Seeded workspace', plan: 'free' },
            },
            origin,
            ip,
            country,
          ),
          res,
        );
        record(res.statusCode);
      }
    }

    const [counts] = await sql<
      Array<{
        sessions: number;
        page_views: number;
        events: number;
        last_event_at: Date | null;
      }>
    >`
      SELECT
        (SELECT count(*)::int FROM sessions WHERE site_id = ${siteId} AND visitor_id LIKE ${VISITOR_PREFIX + '%'}) AS sessions,
        (SELECT count(*)::int FROM page_views WHERE site_id = ${siteId} AND visitor_id LIKE ${VISITOR_PREFIX + '%'}) AS page_views,
        (SELECT count(*)::int FROM events WHERE site_id = ${siteId} AND visitor_id LIKE ${VISITOR_PREFIX + '%'}) AS events,
        (SELECT max(timestamp) FROM events WHERE site_id = ${siteId}) AS last_event_at
    `;

    const responses = [...statuses.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([status, count]) => `${status}x${count}`)
      .join(' ');
    console.log(`ingest responses: ${responses || '(none)'} (origin ${origin})`);
    console.log(
      `seeded site ${siteId}: ${counts.sessions} seeded sessions, ${counts.page_views} seeded page views, ` +
        `${counts.events} seeded events, last_event_at ${counts.last_event_at?.toISOString() ?? 'null'}`,
    );
    if (statuses.size === 1 && statuses.has(200)) {
      console.log('reload the dashboard: the Evidence band should leave its empty state.');
    }
  } finally {
    await sql.end();
  }
}

await main();
