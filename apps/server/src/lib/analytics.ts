import { db } from './db';
import { sites } from '@/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { parseAllowedOrigins } from '@/lib/origin';
import { buildPollutedReferrerConditionSql } from '@/lib/referrer-filter';

function pad(n: number) {
  return n < 10 ? `0${n}` : String(n);
}

function fmtDate(d: Date) {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

// Convert a local-tz wall clock (Y/M/D/h/m/s) to a UTC Date, given the client's
// Date.prototype.getTimezoneOffset() in minutes (i.e. UTC - local).
function localWallToUtc(
  Y: number,
  M: number,
  D: number,
  h: number,
  m: number,
  s: number,
  offsetMinutes: number,
) {
  return new Date(Date.UTC(Y, M - 1, D, h, m, s) + offsetMinutes * 60_000);
}

export type DateRange = {
  from: string; // YYYY-MM-DD kept for daily_stats.date (text column) comparisons
  to: string; // YYYY-MM-DD
  fromDt: string; // UTC ISO 8601 for timestamptz BETWEEN comparisons
  toDt: string; // UTC ISO 8601 for timestamptz BETWEEN comparisons
};

// postgres-js + drizzle's `sql` template mishandles Date instances under the
// describeFirst/unsafe path (Bind skips the 1184 serializer and b.str() blows up
// on Buffer.byteLength(Date)). Binding ISO strings instead lets PG cast text →
// timestamptz server-side. All timestamp/date params in raw sql MUST be strings.
function toIso(d: Date): string {
  return d.toISOString();
}

/**
 * Coerce the named numeric columns of a raw `db.execute()` result set back to
 * JS numbers.
 *
 * The `postgres` driver returns Postgres `bigint`/`numeric` columns — which is
 * what `SUM(int)`, `COUNT(*)`, and any `x * 1.0` expression produce — as JS
 * STRINGS to avoid precision loss. Frontend arithmetic on those strings then
 * fails silently: `rows.reduce((s, r) => s + r.impressions, 0)` concatenates
 * into a garbage total ("0"+"90452"+… ), and `value / garbageTotal` collapses
 * every share to ~0 (the device-split panel rendering all rows as `0%`).
 * `double precision`/`real` columns already come back as numbers, so listing
 * them here is a harmless no-op.
 *
 * Coerce at the API boundary — once, for every consumer (UI + CLI) — instead of
 * sprinkling `Number()` across each frontend call site.
 */
export function numifyRows<T extends Record<string, unknown>>(rows: T[], keys: string[]): T[] {
  return rows.map((row) => {
    const out: Record<string, unknown> = { ...row };
    for (const k of keys) {
      out[k] = row[k] == null ? 0 : Number(row[k]);
    }
    return out as T;
  });
}

/**
 * Returns the active date window for an analytics query.
 *
 * - `from` / `to`: YYYY-MM-DD strings (UTC date of each boundary), kept for
 *   callers that need date-only labels or compare against daily_stats.date.
 * - `fromDt` / `toDt`: UTC ISO timestamps for timestamptz column comparisons.
 * - `query.tz`: client's `Date.prototype.getTimezoneOffset()` in minutes
 *   (UTC - local). When present, custom from/to are interpreted as local days
 *   and shifted into UTC; canned periods pick the local "today" instead of UTC.
 *   Missing `tz` ⇒ behave as UTC (backwards-compat for tools / direct curl).
 * - `period === '24h'` returns a true rolling 24-hour window — tz-agnostic.
 * - Other canned periods are inclusive: `7d` covers 7 calendar days ending today.
 */
export function parseDateRange(query): DateRange {
  const { from, to, period } = query;
  const tzRaw = Number.parseInt(query.tz, 10);
  const offsetMinutes = Number.isFinite(tzRaw) ? tzRaw : 0;

  if (from && to) {
    const [fy, fm, fd] = from.split('-').map(Number);
    const [ty, tm, td] = to.split('-').map(Number);
    const fromDt = localWallToUtc(fy, fm, fd, 0, 0, 0, offsetMinutes);
    const toDt = localWallToUtc(ty, tm, td, 23, 59, 59, offsetMinutes);
    return {
      from: fmtDate(fromDt).slice(0, 10),
      to: fmtDate(toDt).slice(0, 10),
      fromDt: toIso(fromDt),
      toDt: toIso(toDt),
    };
  }

  const now = new Date();

  if (period === '24h') {
    const fromDt = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    return {
      from: fmtDate(fromDt),
      to: fmtDate(now),
      fromDt: toIso(fromDt),
      toDt: toIso(now),
    };
  }

  const periods = {
    '7d': 7,
    '30d': 30,
    '90d': 90,
    '12m': 365,
  };
  // CLI passes ?days=N (integer); web UI passes ?period=Nd. Honor either.
  const daysRaw = Number.parseInt(query.days, 10);
  const days = periods[period] ?? (Number.isFinite(daysRaw) && daysRaw > 0 ? daysRaw : 30);

  // "Today" in the user's tz: shift UTC now backwards by offsetMinutes.
  const localNow = new Date(now.getTime() - offsetMinutes * 60_000);
  const ly = localNow.getUTCFullYear();
  const lm = localNow.getUTCMonth() + 1;
  const ld = localNow.getUTCDate();

  const fromDt = localWallToUtc(ly, lm, ld - (days - 1), 0, 0, 0, offsetMinutes);
  const toDt = localWallToUtc(ly, lm, ld, 23, 59, 59, offsetMinutes);

  return {
    from: fmtDate(fromDt),
    to: fmtDate(toDt),
    fromDt: toIso(fromDt),
    toDt: toIso(toDt),
  };
}

/**
 * Returns the previous period of the same length, ending one second before
 * `range.fromDt`. Used for "vs previous period" comparison.
 */
export function previousPeriod(range: { fromDt: string; toDt: string }): {
  fromDt: string;
  toDt: string;
} {
  const fromMs = new Date(range.fromDt).getTime();
  const toMs = new Date(range.toDt).getTime();
  const span = toMs - fromMs;
  const prevTo = new Date(fromMs - 1000);
  const prevFrom = new Date(prevTo.getTime() - span);
  return { fromDt: toIso(prevFrom), toDt: toIso(prevTo) };
}

// NOTE: the legacy per-user verifySiteAccess gate was deleted. Site scoping
// for /api/analytics/:siteId/* is enforced fail-closed by the auth wrappers
// (extractSiteIdFromRequest + siteInRequestOrg) at the org level;
// sites.user_id is superseded by org membership per db/schema/sites.ts.

/**
 * Load a site row scoped to the caller's org. The org predicate is part of
 * the query itself (not a pre-check), so cross-org reads are impossible by
 * construction. Returns null when the site is outside the org or missing.
 */
export async function siteInOrg(siteId: number, orgId: string) {
  const [site] = await db
    .select()
    .from(sites)
    .where(and(eq(sites.id, siteId), eq(sites.orgId, orgId)));
  return site ?? null;
}

// User-facing dimension key → real sessions column. Dimensions all live on
// `sessions`; page_views joins through session_id to read them.
// Whitelist gates `sql.raw` interpolation — never accept arbitrary group_by.
export const TRAFFIC_DIMENSIONS = {
  source: 'utm_source',
  medium: 'utm_medium',
  campaign: 'utm_campaign',
  referrer: 'referrer_domain',
  country: 'country',
  browser: 'browser',
  os: 'os',
  device: 'device_type',
} as const;
export type TrafficDimension = keyof typeof TRAFFIC_DIMENSIONS;

export function isTrafficDimension(s: unknown): s is TrafficDimension {
  return typeof s === 'string' && Object.prototype.hasOwnProperty.call(TRAFFIC_DIMENSIONS, s);
}

// Counts sessions or page_views grouped by a sessions-table dimension.
// page_views joins sessions to share the same dimension column, so both
// metrics merge cleanly on the same `name` bucket downstream.
export async function getBreakdown(
  siteId: number,
  dateRange: { fromDt: string; toDt: string },
  metric: 'sessions' | 'pageviews',
  dimension: TrafficDimension,
  limit = 20,
) {
  const column = TRAFFIC_DIMENSIONS[dimension];
  let extraFilter = sql``;
  if (dimension === 'referrer') {
    const [siteRow] = (await db.execute(
      sql`SELECT domain, allowed_origins FROM sites WHERE id = ${siteId} LIMIT 1`,
    )) as Array<{ domain: string | null; allowed_origins: string | null }>;
    const siteMeta = {
      domain: siteRow?.domain ?? null,
      allowedOrigins: parseAllowedOrigins(siteRow?.allowed_origins),
    };
    const colRef = metric === 'sessions' ? sql`referrer_domain` : sql`s.referrer_domain`;
    extraFilter = sql`AND NOT ${buildPollutedReferrerConditionSql(colRef, siteMeta)}`;
  }
  if (metric === 'sessions') {
    return db.execute(sql`
      SELECT ${sql.raw(column)} as name, COUNT(*) as count
      FROM sessions
      WHERE site_id = ${siteId}
        AND started_at BETWEEN ${dateRange.fromDt} AND ${dateRange.toDt}
        AND ${sql.raw(column)} IS NOT NULL
        AND ${sql.raw(column)} != ''
        ${extraFilter}
      GROUP BY ${sql.raw(column)}
      ORDER BY count DESC
      LIMIT ${limit}
    `);
  }
  return db.execute(sql`
    SELECT s.${sql.raw(column)} as name, COUNT(*) as count
    FROM page_views pv
    JOIN sessions s ON pv.session_id = s.id
    WHERE pv.site_id = ${siteId}
      AND pv.timestamp BETWEEN ${dateRange.fromDt} AND ${dateRange.toDt}
      AND s.${sql.raw(column)} IS NOT NULL
      AND s.${sql.raw(column)} != ''
      ${extraFilter}
    GROUP BY s.${sql.raw(column)}
    ORDER BY count DESC
    LIMIT ${limit}
  `);
}
