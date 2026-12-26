import { utcDayKey } from '@/lib/utc-day';
const PERIOD_DAYS = { '24h': 1, '7d': 7, '30d': 30, '90d': 90, '12m': 365 } as const;

type GscPeriod = keyof typeof PERIOD_DAYS;

export type GscDateRange = {
  period: GscPeriod | 'custom';
  days: number;
  from: string;
  to: string;
  toExclusive: string;
  previousFrom: string;
  previousTo: string;
  previousToExclusive: string;
};

export function resolveGscDateRange(query: Record<string, unknown>): GscDateRange {
  const customFrom = parseDate(query.from);
  const customTo = parseDate(query.to);

  if (customFrom && customTo && customFrom <= customTo) {
    const days = differenceInDays(customFrom, customTo) + 1;
    return buildRange('custom', days, customFrom, customTo);
  }

  const period = isGscPeriod(query.period) ? query.period : '30d';
  const days = PERIOD_DAYS[period];
  const to = addUtcDays(todayUtc(), -2);
  const from = addUtcDays(to, -(days - 1));
  return buildRange(period, days, from, to);
}

function buildRange(
  period: GscDateRange['period'],
  days: number,
  from: Date,
  to: Date,
): GscDateRange {
  const previousTo = addUtcDays(from, -1);
  const previousFrom = addUtcDays(previousTo, -(days - 1));
  return {
    period,
    days,
    from: formatDate(from),
    to: formatDate(to),
    toExclusive: formatDate(addUtcDays(to, 1)),
    previousFrom: formatDate(previousFrom),
    previousTo: formatDate(previousTo),
    previousToExclusive: formatDate(from),
  };
}

function isGscPeriod(value: unknown): value is GscPeriod {
  return typeof value === 'string' && value in PERIOD_DAYS;
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime()) || formatDate(date) !== value ? null : date;
}

function todayUtc(): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function addUtcDays(value: Date, days: number): Date {
  const result = new Date(value);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

function differenceInDays(from: Date, to: Date): number {
  return Math.round((to.getTime() - from.getTime()) / 86_400_000);
}

function formatDate(value: Date): string {
  return utcDayKey(value);
}

// ── UTC calendar-day window for "Last N days" trend cards ──────────────────
// Pair a fixed N-bar grid of UTC calendar-day labels (D-(N-1) .. today) with
// the matching timestamptz bounds [start of D-(N-1), start of D+1) and the
// previous window shifted back N days. Sharing this window between an
// additive totals query and the per-day trend guarantees
//   Σ trend[*].sessions == totals.sessions  (sessions = COUNT(*))
//   Σ trend[*].pageviews == totals.pageviews (pageviews = pageview events in
//     the window, see lib/metrics/definitions.ts, `pageviews`)
// because both summarize the same rows under the same `Last N days' label.
// (Distinct-count visitors cannot reconcile by construction and are not bound
// by this guarantee.) Bounds are ISO 8601 UTC strings (e.g.
// '2026-08-30T00:00:00.000Z'); callers `::timestamptz` cast them, so the window
// is independent of the DB session TimeZone (the trailing 'Z' pins UTC and the
// driver binds them as text, avoiding Date-param serialization pitfalls).
export type UtcCalendarRange = {
  from: string; // UTC midnight of the oldest labeled day (D-(N-1))
  toExclusive: string; // UTC midnight of the day after the newest label (D+1)
  previousFrom: string; // UTC midnight of D-(2N-1)
  previousToExclusive: string; // == from
};

export type UtcCalendarWindow = {
  labels: string[]; // ['YYYY-MM-DD', ...] oldest-first, length === days
  range: UtcCalendarRange;
};

export function utcCalendarWindow(days: number): UtcCalendarWindow {
  if (!Number.isInteger(days) || days <= 0) {
    throw new Error(`utcCalendarWindow: days must be a positive integer, got ${String(days)}`);
  }
  const today = todayUtc();
  const from = addUtcDays(today, -(days - 1));
  const toExclusive = addUtcDays(today, 1);
  const previousFrom = addUtcDays(from, -days);
  const previousToExclusive = new Date(from);
  const labels: string[] = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    labels.push(formatDate(addUtcDays(today, -offset)));
  }
  return {
    labels,
    range: {
      from: from.toISOString(),
      toExclusive: toExclusive.toISOString(),
      previousFrom: previousFrom.toISOString(),
      previousToExclusive: previousToExclusive.toISOString(),
    },
  };
}
