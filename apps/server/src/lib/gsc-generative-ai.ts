import { utcDayKey } from '@/lib/utc-day';

export const GSC_GENERATIVE_AI_AVAILABLE_FROM = '2026-05-18';

export type GscSearchAnalyticsScope = 'overall' | 'generativeAi';
export type GscSearchAnalyticsType = 'web' | 'image' | 'video' | 'news' | 'discover' | 'googleNews';

export function buildSearchAnalyticsBody({
  startDate,
  endDate,
  dimensions = ['query', 'page'],
  rowLimit = 25000,
  startRow = undefined,
  dimensionFilterGroups = undefined,
  scope = undefined,
  type = undefined,
}: {
  startDate: string;
  endDate: string;
  dimensions?: string[];
  rowLimit?: number;
  startRow?: number;
  dimensionFilterGroups?: unknown;
  scope?: GscSearchAnalyticsScope;
  type?: GscSearchAnalyticsType;
}): Record<string, unknown> {
  const body: Record<string, unknown> = {
    startDate,
    endDate,
    dimensions,
    rowLimit,
    dataState: 'final',
  };
  if (typeof startRow === 'number' && Number.isInteger(startRow) && startRow > 0) {
    body.startRow = startRow;
  }
  if (scope !== undefined) {
    body.scope = scope;
    body.type = type ?? 'web';
  } else if (type !== undefined) {
    body.type = type;
  }
  if (dimensionFilterGroups) body.dimensionFilterGroups = dimensionFilterGroups;
  return body;
}

export function maxIsoDate(a: string, b: string): string {
  return a >= b ? a : b;
}

export function minIsoDate(a: string, b: string): string {
  return a <= b ? a : b;
}

function addUtcDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return utcDayKey(d);
}

/**
 * Splits a multi-day inclusive UTC YYYY-MM-DD range into two contiguous halves.
 * Returns null for single-day or inverted ranges.
 */
export function bisectDateRange(
  startDate: string,
  endDate: string,
): [{ startDate: string; endDate: string }, { startDate: string; endDate: string }] | null {
  if (!startDate || !endDate || startDate >= endDate) return null;
  const startMs = Date.parse(`${startDate}T00:00:00Z`);
  const endMs = Date.parse(`${endDate}T00:00:00Z`);
  const totalDays = Math.round((endMs - startMs) / 86_400_000) + 1;
  if (totalDays <= 1) return null;
  const leftDays = Math.floor(totalDays / 2);
  const mid = addUtcDays(startDate, leftDays - 1);
  return [
    { startDate, endDate: mid },
    { startDate: addUtcDays(mid, 1), endDate },
  ];
}

/**
 * Splits an inclusive UTC YYYY-MM-DD range into contiguous non-overlapping
 * chunks of at most `maxDaysPerChunk` days.
 */
export function splitDateRange(
  startDate: string,
  endDate: string,
  maxDaysPerChunk = 30,
): Array<{ startDate: string; endDate: string }> {
  if (!startDate || !endDate || startDate > endDate) return [];
  const span = Math.max(1, Math.trunc(maxDaysPerChunk));
  const chunks: Array<{ startDate: string; endDate: string }> = [];
  let cursor = startDate;
  while (cursor <= endDate) {
    const chunkEnd = addUtcDays(cursor, span - 1);
    const boundedEnd = chunkEnd <= endDate ? chunkEnd : endDate;
    chunks.push({ startDate: cursor, endDate: boundedEnd });
    if (boundedEnd >= endDate) break;
    cursor = addUtcDays(boundedEnd, 1);
  }
  return chunks;
}

export type GscGenerativeAiTotals = {
  clicks: number;
  clicks_prev: number;
  impressions: number;
  impressions_prev: number;
  avg_ctr: number;
  avg_ctr_prev: number;
  clicks_share: number;
  impressions_share: number;
};

export type GscGenerativeAiSeriesPoint = {
  date: string;
  clicks: number;
  impressions: number;
  ctr: number;
};

export type GscGenerativeAiPageRow = {
  page: string;
  clicks: number;
  clicks_prev: number;
  impressions: number;
  impressions_prev: number;
  delta_clicks: number;
  ctr: number;
};

export type GscGenerativeAiSummary = {
  hasSyncedData: boolean;
  availableFrom: typeof GSC_GENERATIVE_AI_AVAILABLE_FROM;
  totals: GscGenerativeAiTotals;
  timeSeries: GscGenerativeAiSeriesPoint[];
  previousTimeSeries: GscGenerativeAiSeriesPoint[];
  topPages: GscGenerativeAiPageRow[];
};

function finiteNonNegative(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function mapSeriesRows(rows: Array<Record<string, unknown>>): GscGenerativeAiSeriesPoint[] {
  return rows.map((r) => ({
    date: String(r.date ?? ''),
    clicks: finiteNonNegative(r.clicks),
    impressions: finiteNonNegative(r.impressions),
    ctr: finiteNonNegative(r.ctr),
  }));
}

export function computeShare(part: number, whole: number): number {
  const p = finiteNonNegative(part);
  const w = finiteNonNegative(whole);
  if (w <= 0 || p <= 0) return 0;
  return Math.min(1, p / w);
}

export function buildGenerativeAiSummary({
  totalsRow,
  overallClicks,
  overallImpressions,
  hasSyncedData,
  timeSeries,
  previousTimeSeries = [],
  topPages,
}: {
  totalsRow: Record<string, unknown> | null | undefined;
  overallClicks: number;
  overallImpressions: number;
  hasSyncedData: boolean;
  timeSeries: Array<Record<string, unknown>>;
  previousTimeSeries?: Array<Record<string, unknown>>;
  topPages: Array<Record<string, unknown>>;
}): GscGenerativeAiSummary {
  const row = totalsRow ?? {};
  const clicks = finiteNonNegative(row.clicks);
  const clicksPrev = finiteNonNegative(row.clicks_prev);
  const impressions = finiteNonNegative(row.impressions);
  const impressionsPrev = finiteNonNegative(row.impressions_prev);

  return {
    hasSyncedData: Boolean(hasSyncedData),
    availableFrom: GSC_GENERATIVE_AI_AVAILABLE_FROM,
    totals: {
      clicks,
      clicks_prev: clicksPrev,
      impressions,
      impressions_prev: impressionsPrev,
      avg_ctr: impressions > 0 ? clicks / impressions : 0,
      avg_ctr_prev: impressionsPrev > 0 ? clicksPrev / impressionsPrev : 0,
      clicks_share: computeShare(clicks, overallClicks),
      impressions_share: computeShare(impressions, overallImpressions),
    },
    timeSeries: mapSeriesRows(timeSeries),
    previousTimeSeries: mapSeriesRows(previousTimeSeries),
    topPages: topPages.map((r) => {
      const pageClicks = finiteNonNegative(r.clicks);
      const pageClicksPrev = finiteNonNegative(r.clicks_prev);
      const pageImpressions = finiteNonNegative(r.impressions);
      const pageImpressionsPrev = finiteNonNegative(r.impressions_prev);
      return {
        page: String(r.page ?? ''),
        clicks: pageClicks,
        clicks_prev: pageClicksPrev,
        impressions: pageImpressions,
        impressions_prev: pageImpressionsPrev,
        delta_clicks: pageClicks - pageClicksPrev,
        ctr: finiteNonNegative(r.ctr),
      };
    }),
  };
}
