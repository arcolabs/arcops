// src/tests/evidence-overview-reconciliation.pg.test.ts
//
// Regression test for the product_usage additive-reconciliation invariant on
// GET /api/sites/:id/evidence/overview:
//
//   Σ product_usage.trend[*].sessions   === product_usage.totals.sessions
//   Σ product_usage.trend[*].pageviews  === product_usage.totals.pageviews
//
// (Distinct-count visitors cannot reconcile — per-day vs window-wide — and are
// not asserted.)
//
// The bug: product_usage.totals came from sessionAggregates14d whose window was
// the rolling `started_at >= now() - interval '7 days'` (anchored to the
// request instant), while product_usage.trend rendered seven UTC calendar-day
// labels D-6..today via the route's `last7Days()` join against
// visitorSparkline7d buckets. The slice `[now()-7d, start-of-D-6-UTC)` lies in
// calendar day D-7, so it was counted in totals but matches no trend label;
// sessions and pageviews (both additive) dropped from the trend by exactly the
// gap, producing Σ trend < totals whenever a session landed there.
//
// The fix (route-local to overview.ts): totals and trend now share one UTC
// calendar-day window produced by `utcCalendarWindow(7)` in gsc-date-range.ts,
// passed to the new `sessionAggregatesByRange` / `visitorSparklineByRange`
// domain helpers. `sessionAggregates14d` / `visitorSparkline7d` keep their
// rolling-168h semantics for summary.ts and sites/index.ts (which expose only
// distinct-count visitors).
//
// This test seeds one session at the deterministic midpoint of the
// rolling-vs-calendar gap (always in D-7, always >= now()-7d) and one inside
// today's labeled bucket (`earlierTodayUtc()`), then exercises the route's actual
// product_usage assembly — the TenantDB domain verbs and the route's exported
// `buildProductUsageBlock` helper, both driven by the shared
// `utcCalendarWindow(7)` — and asserts the additive invariant.
//
// Pre-fix this test FAILS: totals.sessions === 2, Σ trend.sessions === 1.
// Post-fix this test PASSES: totals.sessions === 1, Σ trend.sessions === 1.
//
// Requires ARCOPS_TEST_PG_URL (a throwaway Postgres). Absent -> skips cleanly
// so plain `bun test` (the CI `test` job, no DB) stays green. The disposable
// Postgres harness (`postgres:17-alpine`, default UTC) satisfies the
// asserted session TimeZone.
//
// Run locally (bounded):
//   bun scripts/run-with-disposable-postgres.ts -- \
//     bun test --timeout 30000 src/tests/evidence-overview-reconciliation.pg.test.ts

import { afterAll, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { assertDisposablePostgresUrl } from './disposable-postgres';
import { seedUnrelatedOwner } from '@/tests/unrelated-owner';

const PG_URL = process.env.ARCOPS_TEST_PG_URL;
if (PG_URL) assertDisposablePostgresUrl(PG_URL, 'ARCOPS_TEST_PG_URL');
const describePg = PG_URL ? describe : describe.skip;

const DAY_MS = 86_400_000;

// The deterministic midpoint of the rolling-vs-calendar gap
// [now()-7d, start-of-D-6-UTC): always in calendar day D-7 and always
// >= now()-7d, regardless of the request's time of day.
function rollingCalendarGapMidnight(): Date {
  const now = new Date();
  const todayMidnight = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
  const startOfD6 = new Date(todayMidnight.getTime() - 6 * DAY_MS);
  const rollingLower = new Date(now.getTime() - 7 * DAY_MS);
  return new Date((rollingLower.getTime() + startOfD6.getTime()) / 2);
}

// The latest instant that is both already in the past and inside TODAY's UTC
// calendar day — the bucket the 7-day window labels last.
//
// This used to be `new Date(Date.now() - 60 * 60 * 1000)`, on the stated
// assumption that one hour ago is always today (D-0). That is false for the
// first hour of every UTC day: at 00:22Z "one hour ago" is 23:22Z yesterday,
// so the seeded session landed in trend[5] while every assertion pinned it to
// trend[6]. Three assertions in this suite then failed in the tenant-isolation
// job whenever CI started between 00:00 and 01:00Z (2026-09-22: the three
// docs-only PRs #285-#287 triggered at 00:15Z and went red on this suite alone,
// which blocked their merge). The helper now clamps to today's midnight instead
// of assuming, and the hostile-clock regression test at the bottom of this file
// proves the invariant holds at 00:22Z rather than merely avoiding that hour.
function earlierTodayUtc(): Date {
  const now = new Date();
  const todayMidnightUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const oneHourAgo = now.getTime() - 60 * 60 * 1000;
  // `max` keeps the instant in today's bucket; `min` keeps it out of the future
  // (they coincide only at exactly 00:00:00.000Z, where today's midnight IS
  // now, so the session is still already started).
  return new Date(Math.min(now.getTime(), Math.max(todayMidnightUtc, oneHourAgo)));
}

function dateOnly(value: unknown): string | null {
  if (value == null) return null;
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(d.getTime()) ? d.toISOString().slice(0, 10) : null;
}

describePg('evidence/overview product_usage reconciliation (real Postgres)', () => {
  let sql: postgres.Sql;
  let appClient: postgres.Sql | undefined;
  let TenantDB: typeof import('@/lib/db/tenant').TenantDB;
  let utcCalendarWindow: typeof import('@/lib/gsc-date-range').utcCalendarWindow;
  let buildProductUsageBlock: typeof import('@/routes/api/sites/$id/evidence/overview').buildProductUsageBlock;

  const orgId = crypto.randomUUID();
  let siteId: number;

  beforeAll(async () => {
    // App modules read env at import time: point the pool at the test DB and
    // configure Better Auth + AES env before importing anything that touches
    // them (the route transitively pulls withAuthOrToken -> auth -> crypto).
    process.env.DATABASE_URL = PG_URL!;
    process.env.DATABASE_URL_MIGRATE = PG_URL!;
    process.env.ENCRYPTION_KEY = 'a'.repeat(64);
    process.env.BETTER_AUTH_URL ||= 'http://localhost';
    process.env.BETTER_AUTH_SECRET ||= 'x'.repeat(32);
    process.env.ORG_API_RATE_LIMIT_PER_MIN ||= '0';

    sql = postgres(PG_URL!, { max: 2 });
    await sql.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    const dir = path.join(import.meta.dir, '../db/migrations');
    const files = readdirSync(dir)
      .filter((file) => file.endsWith('.sql'))
      .sort();
    for (const file of files) {
      const migration = readFileSync(path.join(dir, file), 'utf8');
      for (const statement of migration.split('--> statement-breakpoint')) {
        if (statement.trim()) await sql.unsafe(statement.trim());
      }
    }

    const { resetCryptoForTests } = await import('@/lib/crypto');
    resetCryptoForTests();

    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${orgId}, 'Evidence Overview Test', 'evidence-overview-test', now())
    `;

    await seedUnrelatedOwner(sql, orgId);
    const [site] = await sql`
      INSERT INTO sites (domain, name, org_id)
      VALUES ('evidence-overview.test', 'Evidence Overview Site', ${orgId})
      RETURNING id
    `;
    siteId = site.id;

    const tenantModule = await import('@/lib/db/tenant');
    TenantDB = tenantModule.TenantDB;
    const gscDateRangeModule = await import('@/lib/gsc-date-range');
    utcCalendarWindow = gscDateRangeModule.utcCalendarWindow;
    const overviewModule = await import('@/routes/api/sites/$id/evidence/overview');
    buildProductUsageBlock = overviewModule.buildProductUsageBlock;
    const client = await import('@/db/client');
    appClient = (client.db as any).$client;
  }, 30_000);

  afterAll(async () => {
    // Defensive un-pin: the hostile-clock regression test restores the real
    // clock in its own `finally`, but a throw before that must not leave the
    // suite's clock frozen for the tenant-isolation job's next suite in the
    // same process.
    setSystemTime();
    // Deterministic, timeout-safe teardown: both pools close concurrently (a
    // wedged driver promise on one must not starve the other), and the hook
    // itself settles within a hard cap even if a socket close dangles.
    const closing = Promise.allSettled([appClient?.end({ timeout: 2 }), sql?.end({ timeout: 2 })]);
    await Promise.race([closing, new Promise((resolve) => setTimeout(resolve, 5_000))]);
  }, 10_000);

  async function seedSession(opts: {
    startedAt: Date;
    visitorId: string;
    /** Activity events on the session row: pageviews plus custom events. */
    pageCount?: number;
    /**
     * Pageview events to write as page_views rows. Defaults to `pageCount`
     * (a plain browsing session); pass fewer to model a session whose extra
     * activity was custom events, which is the case that separates the
     * pageview rule from sessions.page_count.
     */
    pageViews?: number;
    isBounce?: boolean;
    duration?: number;
  }): Promise<void> {
    const pageCount = opts.pageCount ?? 1;
    const pageViews = opts.pageViews ?? pageCount;
    const isBounce = opts.isBounce ?? false;
    const duration = opts.duration ?? 10;
    const sessionId = `s-${crypto.randomUUID()}`;
    await sql`
      INSERT INTO sessions (id, site_id, visitor_id, started_at, last_activity, page_count, is_bounce, duration)
      VALUES (
        ${sessionId}, ${siteId}, ${opts.visitorId},
        ${opts.startedAt}, ${opts.startedAt}, ${pageCount}, ${isBounce}, ${duration}
      )
    `;
    for (let i = 0; i < pageViews; i += 1) {
      await sql`
        INSERT INTO page_views (site_id, session_id, visitor_id, pathname, timestamp)
        VALUES (${siteId}, ${sessionId}, ${opts.visitorId}, '/', ${opts.startedAt})
      `;
    }
  }

  async function currentTimeZone(): Promise<string> {
    const rows = await sql`SHOW TIME ZONE`;
    return String(Object.values(rows[0] as Record<string, unknown>)[0]);
  }

  // ── Additive invariant: the bug report's headline assertion ────────────────

  test('Σ trend.sessions == totals.sessions and Σ trend.pageviews == totals.pageviews, including a session in the rolling-vs-calendar gap', async () => {
    await sql`DELETE FROM sessions WHERE site_id = ${siteId}`;
    await seedSession({ startedAt: rollingCalendarGapMidnight(), visitorId: 'gap', pageCount: 1 });
    await seedSession({ startedAt: earlierTodayUtc(), visitorId: 'now', pageCount: 1 });

    const tdb = TenantDB.forOrg(orgId);
    const usageWindow = utcCalendarWindow(7);
    const [sessionRow] = await tdb.sessionAggregatesByRange([siteId], usageWindow.range);
    const sparkRows = await tdb.visitorSparklineByRange([siteId], usageWindow.range);
    const block = buildProductUsageBlock(sessionRow ?? null, sparkRows, usageWindow);

    const trendSessions = block.trend.reduce((sum, r) => sum + r.sessions, 0);
    const trendPageviews = block.trend.reduce((sum, r) => sum + r.pageviews, 0);

    // The in-window session lands in both totals and the trend's today bar;
    // the gap session (D-7, before start-of-D-6-UTC) is excluded from both
    // because totals and trend share the UTC-calendar-day window.
    expect(block.totals.sessions).toBe(1);
    expect(block.totals.pageviews).toBe(1);
    expect(trendSessions).toBe(block.totals.sessions);
    expect(trendPageviews).toBe(block.totals.pageviews);

    // The gap session is classified in the *previous* calendar-week window
    // (D-13..D-7), where the rolling-168h total previously counted it in
    // *_now (rolling-168h starts at now()-7d, which sits inside D-7).
    expect(block.totals.sessions_previous).toBe(1);
    expect(block.totals.pageviews_previous).toBe(1);

    // Fixed 7-bar grid for the `Last 7 days' label; the in-window bar is today.
    expect(block.trend.length).toBe(7);
    expect(block.window).toBe('Last 7 days');
    const todayLabel = block.trend[6].date;
    expect(todayLabel).toBe(usageWindow.labels[6]);
    expect(block.trend[6].sessions).toBe(1);
    expect(block.trend[6].pageviews).toBe(1);
    expect(block.trend[6].visitors).toBe(1);

    // The gap day's bar (if it were labeled) would be D-7 — outside the window
    // — so every bar except today's is zero.
    expect(block.trend.slice(0, 6).every((r) => r.sessions === 0 && r.pageviews === 0)).toBe(true);
  });

  // ── Sparkline narrowing: no orphan D-7 bucket drifts into the trend join ────

  test('visitorSparklineByRange returns only buckets within the window (no orphan D-7 bucket)', async () => {
    await sql`DELETE FROM sessions WHERE site_id = ${siteId}`;
    await seedSession({ startedAt: rollingCalendarGapMidnight(), visitorId: 'gap', pageCount: 1 });
    await seedSession({ startedAt: earlierTodayUtc(), visitorId: 'now', pageCount: 1 });

    const tdb = TenantDB.forOrg(orgId);
    const usageWindow = utcCalendarWindow(7);
    const sparkRows = await tdb.visitorSparklineByRange([siteId], usageWindow.range);

    const labels = new Set(usageWindow.labels);
    const dayKeys = sparkRows.map((row) => dateOnly(row.d));
    const orphanBuckets = dayKeys.filter((d) => d !== null && !labels.has(d));
    expect(orphanBuckets).toEqual([]);
    // Only the in-window (today) session produces a bucket — the gap session's
    // bucket is outside the window and is not returned at all (previously it
    // was returned and dropped by the `last7Days()` label join).
    expect(sparkRows.length).toBe(1);
    expect(dateOnly(sparkRows[0].d)).toBe(usageWindow.labels[6]);
    expect(Number(sparkRows[0].sessions)).toBe(1);
    expect(Number(sparkRows[0].pageviews)).toBe(1);
  });

  // ── Window alignment by construction: labels and bounds share one source ──

  test('utcCalendarWindow(7) aligns labels and timestamptz bounds (from = first label midnight, toExclusive = day after last label)', () => {
    const usageWindow = utcCalendarWindow(7);
    const { labels, range } = usageWindow;
    expect(labels.length).toBe(7);
    // range.from is UTC midnight of the first (oldest) label.
    expect(range.from.startsWith(`${labels[0]}T`)).toBe(true);
    // previous window abuts the current window (previousToExclusive == from).
    expect(range.previousToExclusive).toBe(range.from);
    const previousFromMs = new Date(range.previousFrom).getTime();
    const previousToExclusiveMs = new Date(range.previousToExclusive).getTime();
    expect(Math.round((previousToExclusiveMs - previousFromMs) / DAY_MS)).toBe(7);
    const fromMs = new Date(range.from).getTime();
    const toExclusiveMs = new Date(range.toExclusive).getTime();
    expect(Math.round((toExclusiveMs - fromMs) / DAY_MS)).toBe(7);
    // toExclusive is UTC midnight of the day after the newest label.
    const dayAfterLast = new Date(`${labels[labels.length - 1]}T00:00:00.000Z`);
    dayAfterLast.setUTCDate(dayAfterLast.getUTCDate() + 1);
    expect(range.toExclusive).toBe(dayAfterLast.toISOString());
    // All four bounds land on UTC midnight (T...:00:00.000Z).
    for (const bound of [
      range.from,
      range.toExclusive,
      range.previousFrom,
      range.previousToExclusive,
    ]) {
      expect(bound.endsWith('T00:00:00.000Z')).toBe(true);
    }
    // The labels are the 7 contiguous UTC calendar days ending today and are
    // strictly contiguous (no gap).
    for (let i = 1; i < labels.length; i += 1) {
      const prev = new Date(`${labels[i - 1]}T00:00:00.000Z`);
      const curr = new Date(`${labels[i]}T00:00:00.000Z`);
      expect(curr.getTime() - prev.getTime()).toBe(DAY_MS);
    }
  });

  // ── Additive propagation, and the rule that pageviews are events ───────────

  test('pageviews count pageview events, so activity beyond pageviews does not inflate them', async () => {
    const tdb = TenantDB.forOrg(orgId);
    const usageWindow = utcCalendarWindow(7);

    // One browsing session: four activity events and four pageviews.
    await sql`DELETE FROM sessions WHERE site_id = ${siteId}`;
    await seedSession({ startedAt: earlierTodayUtc(), visitorId: 'multi', pageCount: 4 });
    let [sessionRow] = await tdb.sessionAggregatesByRange([siteId], usageWindow.range);
    let sparkRows = await tdb.visitorSparklineByRange([siteId], usageWindow.range);
    let block = buildProductUsageBlock(sessionRow ?? null, sparkRows, usageWindow);
    expect(block.totals.sessions).toBe(1);
    expect(block.totals.pageviews).toBe(4);
    expect(block.trend.reduce((sum, r) => sum + r.pageviews, 0)).toBe(4);
    expect(block.trend[6].pageviews).toBe(4);

    // Same row count, but three of those events were custom events rather than
    // page views: sessions stays 1, pageviews follow the pageview events alone.
    // This is the assertion the old SUM(page_count) definition could not make.
    await sql`DELETE FROM sessions WHERE site_id = ${siteId}`;
    await seedSession({
      startedAt: earlierTodayUtc(),
      visitorId: 'multi',
      pageCount: 4,
      pageViews: 1,
    });
    [sessionRow] = await tdb.sessionAggregatesByRange([siteId], usageWindow.range);
    sparkRows = await tdb.visitorSparklineByRange([siteId], usageWindow.range);
    block = buildProductUsageBlock(sessionRow ?? null, sparkRows, usageWindow);
    expect(block.totals.sessions).toBe(1);
    expect(block.totals.pageviews).toBe(1);
    expect(block.trend[6].sessions).toBe(1);
    expect(block.trend[6].pageviews).toBe(1);
    expect(block.trend.reduce((sum, r) => sum + r.pageviews, 0)).toBe(block.totals.pageviews);
  });

  // ── Empty window: no sessions -> 7 zero bars, totals 0, state empty ────────

  test('an empty window produces a fixed 7-bar zero grid and state="empty"', async () => {
    await sql`DELETE FROM sessions WHERE site_id = ${siteId}`;

    const tdb = TenantDB.forOrg(orgId);
    const usageWindow = utcCalendarWindow(7);
    const sessionRows = await tdb.sessionAggregatesByRange([siteId], usageWindow.range);
    const sparkRows = await tdb.visitorSparklineByRange([siteId], usageWindow.range);
    const block = buildProductUsageBlock(sessionRows[0] ?? null, sparkRows, usageWindow);

    expect(block.state).toBe('empty');
    expect(block.totals.sessions).toBe(0);
    expect(block.totals.pageviews).toBe(0);
    expect(block.totals.visitors).toBe(0);
    expect(block.trend.length).toBe(7);
    expect(
      block.trend.every((r) => r.sessions === 0 && r.pageviews === 0 && r.visitors === 0),
    ).toBe(true);
  });

  // ── Stale window: a session older than 24h but inside the 7-day window ─────
  //    surfaces state="stale" while still reconciling Σ trend == totals.

  test('a >24h-old session inside the window reconciles Σ trend == totals and reports state="stale"', async () => {
    await sql`DELETE FROM sessions WHERE site_id = ${siteId}`;
    const twoDaysAgo = new Date(Date.now() - 2 * DAY_MS);
    await seedSession({ startedAt: twoDaysAgo, visitorId: 'stale', pageCount: 1 });

    const tdb = TenantDB.forOrg(orgId);
    const usageWindow = utcCalendarWindow(7);
    const sessionRows = await tdb.sessionAggregatesByRange([siteId], usageWindow.range);
    const sparkRows = await tdb.visitorSparklineByRange([siteId], usageWindow.range);
    const block = buildProductUsageBlock(sessionRows[0] ?? null, sparkRows, usageWindow);

    expect(block.state).toBe('stale');
    expect(block.totals.sessions).toBe(1);
    expect(block.totals.pageviews).toBe(1);
    const trendSessions = block.trend.reduce((sum, r) => sum + r.sessions, 0);
    const trendPageviews = block.trend.reduce((sum, r) => sum + r.pageviews, 0);
    expect(trendSessions).toBe(block.totals.sessions);
    expect(trendPageviews).toBe(block.totals.pageviews);
    // The two-day-old session lands on the D-2 bar (label index 4 from the oldest).
    const twoDaysAgoLabel = new Date(Date.now() - 2 * DAY_MS).toISOString().slice(0, 10);
    expect(twoDaysAgoLabel).toBe(usageWindow.labels[4]);
    expect(block.trend[4].sessions).toBe(1);
    expect(block.trend[4].pageviews).toBe(1);
  });

  // ── Multi-day coverage: sessions across all 7 labeled days all reconcile ────

  test('sessions spread across all 7 labeled days each reconcile additively', async () => {
    await sql`DELETE FROM sessions WHERE site_id = ${siteId}`;
    const usageWindow = utcCalendarWindow(7);
    let expectedTotalSessions = 0;
    let expectedTotalPageviews = 0;
    for (let i = 0; i < usageWindow.labels.length; i += 1) {
      const label = usageWindow.labels[i];
      // middle of each labeled UTC calendar day
      const startedAt = new Date(`${label}T12:00:00.000Z`);
      // Don't seed "today" with a future timestamp (label[6] is today; mid-day
      // may be after now near the end of the day). If mid-day today is in the
      // future, fall back to an instant that is both in the past and in today's
      // bucket so the session is always already started.
      const safeStarted = startedAt.getTime() > Date.now() ? earlierTodayUtc() : startedAt;
      const pageCount = i + 1;
      await seedSession({
        startedAt: safeStarted,
        visitorId: `d${i}`,
        pageCount,
      });
      expectedTotalSessions += 1;
      expectedTotalPageviews += pageCount;
    }

    const tdb = TenantDB.forOrg(orgId);
    const sessionRows = await tdb.sessionAggregatesByRange([siteId], usageWindow.range);
    const sparkRows = await tdb.visitorSparklineByRange([siteId], usageWindow.range);
    const block = buildProductUsageBlock(sessionRows[0] ?? null, sparkRows, usageWindow);

    expect(block.totals.sessions).toBe(expectedTotalSessions);
    expect(block.totals.pageviews).toBe(expectedTotalPageviews);
    const trendSessions = block.trend.reduce((sum, r) => sum + r.sessions, 0);
    const trendPageviews = block.trend.reduce((sum, r) => sum + r.pageviews, 0);
    expect(trendSessions).toBe(block.totals.sessions);
    expect(trendPageviews).toBe(block.totals.pageviews);
    expect(block.trend.length).toBe(7);
  });

  // ── Disposable container is UTC, so the deficit isolates the rolling-vs-
  //    calendar mismatch and not a session-TZ bucket-key desync (the report
  //    acknowledges the TZ desync as a separate, out-of-scope defect).

  test('disposable Postgres session TimeZone is UTC (the reproduction precondition)', async () => {
    const tz = await currentTimeZone();
    // Both names are UTC: the devhost container reports `UTC`, GitHub's
    // postgres service reports `Etc/UTC`. The precondition is the zone, not
    // the spelling, and asserting the spelling only failed in CI - where this
    // suite had never run until it was wired into the tenant-isolation job.
    expect(['UTC', 'Etc/UTC']).toContain(tz);
  });

  // ── org-scoping: an org can only summarize its own sites ───────────────────

  test('sessionAggregatesByRange is org-scoped: a foreign org sees no rows', async () => {
    await sql`DELETE FROM sessions WHERE site_id = ${siteId}`;
    await seedSession({ startedAt: earlierTodayUtc(), visitorId: 'now', pageCount: 1 });

    const otherOrgId = crypto.randomUUID();
    await sql`
      INSERT INTO organization (id, name, slug, created_at)
      VALUES (${otherOrgId}, 'Other Org', 'evidence-overview-other', now())
    `;

    await seedUnrelatedOwner(sql, otherOrgId);
    try {
      const tdbOther = TenantDB.forOrg(otherOrgId);
      const usageWindow = utcCalendarWindow(7);
      const rows = await tdbOther.sessionAggregatesByRange([siteId], usageWindow.range);
      expect(rows.length).toBe(0);
      const sparkRows = await tdbOther.visitorSparklineByRange([siteId], usageWindow.range);
      expect(sparkRows.length).toBe(0);

      // The owning org still sees the session.
      const tdbOwn = TenantDB.forOrg(orgId);
      const [ownRow] = await tdbOwn.sessionAggregatesByRange([siteId], usageWindow.range);
      expect(Number(ownRow?.sessions_now ?? 0)).toBe(1);
    } finally {
      // Don't leak a second org into the shared container between tests.
      await sql`DELETE FROM organization WHERE id = ${otherOrgId}`;
    }
  });

  // ── Hostile clock: the UTC-midnight regression that broke this suite ───────
  //
  // Every assertion above pins the freshly-seeded session to `trend[6]` (today's
  // label). Between 00:00 and 01:00Z a now-relative seed lands in YESTERDAY's
  // bucket instead, so those assertions failed on the time of day alone. This
  // test freezes the clock at the instant the tenant-isolation job ran on
  // 2026-09-22 (the run that turned the docs-only PRs #285-#287 red) and
  // re-asserts the invariant, so a future edit that reintroduces a now-relative
  // "today" seed fails here instead of failing CI for one hour every night.

  test("a session seeded during the first hour of a UTC day still lands in today's bucket (regression: the 00:00-01:00Z flake)", async () => {
    setSystemTime(new Date('2026-09-22T00:22:00.000Z'));
    try {
      // The helper's contract, asserted directly: in the past, and inside
      // today's UTC day. At this clock the old `Date.now() - 1h` returned
      // 2026-09-21T23:22Z, which satisfies neither half of the second condition.
      const seeded = earlierTodayUtc();
      expect(seeded.getTime()).toBeLessThanOrEqual(Date.now());
      expect(seeded.toISOString().slice(0, 10)).toBe('2026-09-22');

      await sql`DELETE FROM sessions WHERE site_id = ${siteId}`;
      await seedSession({ startedAt: seeded, visitorId: 'midnight', pageCount: 2 });

      const tdb = TenantDB.forOrg(orgId);
      const usageWindow = utcCalendarWindow(7);
      // The window must be anchored to the frozen day too, otherwise this test
      // proves nothing about the label alignment it exists for.
      expect(usageWindow.labels[6]).toBe('2026-09-22');

      const [sessionRow] = await tdb.sessionAggregatesByRange([siteId], usageWindow.range);
      const sparkRows = await tdb.visitorSparklineByRange([siteId], usageWindow.range);
      const block = buildProductUsageBlock(sessionRow ?? null, sparkRows, usageWindow);

      // The invariant the three failed assertions were checking: counted once in
      // the totals, once on today's bar, and the trend sums back to the totals.
      expect(block.totals.sessions).toBe(1);
      expect(block.totals.pageviews).toBe(2);
      expect(block.trend[6].sessions).toBe(1);
      expect(block.trend[6].pageviews).toBe(2);
      expect(block.trend.reduce((sum, r) => sum + r.sessions, 0)).toBe(block.totals.sessions);
      expect(block.trend.reduce((sum, r) => sum + r.pageviews, 0)).toBe(block.totals.pageviews);
      // Nothing leaked into yesterday's bar, which is what the old helper did.
      expect(block.trend[5].sessions).toBe(0);
      expect(block.trend[5].pageviews).toBe(0);
      // A 22-minute-old session is fresh. Staleness is Date.now()-relative
      // inside buildProductUsageBlock, so it must follow the frozen clock too;
      // asserting `ready` proves the pin reached the code under test.
      expect(block.state).toBe('ready');
    } finally {
      setSystemTime();
    }
  });
});
