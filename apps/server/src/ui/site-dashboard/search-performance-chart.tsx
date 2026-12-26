import { useMemo, useState } from 'react';

import { ArcopsEChart, type ArcopsEChartOption, trendAxisPointer } from '@/ui/echart';
import {
  ChartEmpty,
  formatChartDate,
  formatChartLabel,
  formatCompactNumber,
} from '@/ui/chart-utils';
import { formatCount, formatPercent } from '@/ui/format';

export type SearchEngineTone = 'google' | 'google-ai' | 'bing' | 'yandex';

export type SearchChartMetricKey = 'clicks' | 'impressions' | 'ctr' | 'position';

export type SearchTimeSeriesPoint = {
  date: string;
  clicks: number;
  impressions: number;
  ctr: number;
  position?: number;
};

export type SearchKpiItem = {
  /** Chart metric key when clicking this card toggles the series. Omit for static KPIs (e.g. Indexed pages, SQI). */
  metric?: SearchChartMetricKey;
  label: string;
  value: string;
  detail?: string;
  tone?: 'neutral' | 'positive' | 'warning';
};

export type SearchInsightItem = {
  label: string;
  value: string;
  detail: string;
};

export type SearchEnginePalette = {
  primary: string;
  secondary: string;
};

export const SEARCH_ENGINE_PALETTES: Record<SearchEngineTone, SearchEnginePalette> = {
  google: { primary: '#18181b', secondary: '#2563eb' },
  'google-ai': { primary: '#2563eb', secondary: '#0d9488' },
  bing: { primary: '#0d9488', secondary: '#6366f1' },
  yandex: { primary: '#e45f38', secondary: '#4a6fa5' },
};

export type SearchMetricDefinition = {
  key: SearchChartMetricKey;
  label: string;
  shortLabel: string;
  inverse: boolean;
  isRate: boolean;
  axisFormatter: (value: number) => string;
  valueFormatter: (value: number) => string;
  summaryFormatter: (value: number) => string;
};

export function getSearchMetricDefinition(metric: SearchChartMetricKey): SearchMetricDefinition {
  switch (metric) {
    case 'impressions':
      return {
        key: 'impressions',
        label: 'Impressions',
        shortLabel: 'Impressions',
        inverse: false,
        isRate: false,
        axisFormatter: formatCompactNumber,
        valueFormatter: formatCount,
        summaryFormatter: formatCompactNumber,
      };
    case 'ctr':
      return {
        key: 'ctr',
        label: 'CTR',
        shortLabel: 'CTR',
        inverse: false,
        isRate: true,
        axisFormatter: (value) => formatPercent(value),
        valueFormatter: (value) => formatPercent(value),
        summaryFormatter: (value) => formatPercent(value),
      };
    case 'position':
      return {
        key: 'position',
        label: 'Average position',
        shortLabel: 'Position',
        inverse: true,
        isRate: false,
        axisFormatter: (value) => (value > 0 ? value.toFixed(0) : ''),
        valueFormatter: (value) => (value > 0 ? value.toFixed(1) : 'n/a'),
        summaryFormatter: (value) => (value > 0 ? value.toFixed(1) : 'n/a'),
      };
    default:
      return {
        key: 'clicks',
        label: 'Clicks',
        shortLabel: 'Clicks',
        inverse: false,
        isRate: false,
        axisFormatter: formatCompactNumber,
        valueFormatter: formatCount,
        summaryFormatter: formatCompactNumber,
      };
  }
}

/**
 * Toggle a metric inside a 1-to-2 active metric selection.
 * - Keeps at least 1 metric active when clicking the sole active metric.
 * - Adds a 2nd metric when only 1 is active.
 * - When 2 are already active, replaces the oldest so clicking feels direct.
 */
export function toggleActiveMetrics(
  current: ReadonlyArray<SearchChartMetricKey>,
  metric: SearchChartMetricKey,
  available?: ReadonlyArray<SearchChartMetricKey>,
): SearchChartMetricKey[] {
  if (available && !available.includes(metric)) {
    return [...current];
  }
  const index = current.indexOf(metric);
  if (index !== -1) {
    if (current.length <= 1) return [metric];
    return current.filter((item) => item !== metric);
  }
  if (current.length < 2) {
    return [...current, metric];
  }
  return [current[1], metric];
}

export function normalizeActiveMetrics(
  activeMetrics: ReadonlyArray<SearchChartMetricKey>,
  available: ReadonlyArray<SearchChartMetricKey>,
): SearchChartMetricKey[] {
  const valid = activeMetrics.filter(
    (m, idx) => available.includes(m) && activeMetrics.indexOf(m) === idx,
  );
  if (valid.length > 0) return valid.slice(0, 2);
  const defaults: SearchChartMetricKey[] = ['clicks', 'impressions'].filter((m) =>
    available.includes(m as SearchChartMetricKey),
  ) as SearchChartMetricKey[];
  if (defaults.length > 0) return defaults;
  return available.length > 0 ? [available[0]] : ['clicks'];
}

export function metricPointValue(
  row: SearchTimeSeriesPoint,
  metric: SearchChartMetricKey,
): number | null {
  if (metric === 'position') {
    return row.position != null && row.position > 0 ? row.position : null;
  }
  const value = row[metric];
  return Number.isFinite(value) ? value : 0;
}

export function aggregateSearchMetric(
  rows: ReadonlyArray<SearchTimeSeriesPoint>,
  metric: SearchChartMetricKey,
): number {
  if (rows.length === 0) return 0;
  if (metric === 'ctr') {
    const impressions = rows.reduce((sum, row) => sum + row.impressions, 0);
    return impressions > 0 ? rows.reduce((sum, row) => sum + row.clicks, 0) / impressions : 0;
  }
  if (metric === 'position') {
    let weightedSum = 0;
    let totalWeight = 0;
    let fallbackSum = 0;
    let fallbackCount = 0;
    for (const row of rows) {
      if (row.position == null || row.position <= 0) continue;
      if (row.impressions > 0) {
        weightedSum += row.position * row.impressions;
        totalWeight += row.impressions;
      }
      fallbackSum += row.position;
      fallbackCount += 1;
    }
    if (totalWeight > 0) return weightedSum / totalWeight;
    return fallbackCount > 0 ? fallbackSum / fallbackCount : 0;
  }
  return rows.reduce((sum, row) => sum + row[metric], 0);
}

export function countActiveDays(rows: ReadonlyArray<SearchTimeSeriesPoint>): number {
  let count = 0;
  for (const row of rows) {
    if (row.clicks > 0 || row.impressions > 0) count += 1;
  }
  return count;
}

export function getActiveSinceDate(rows: ReadonlyArray<SearchTimeSeriesPoint>): string | null {
  for (const row of rows) {
    if (row.clicks > 0 || row.impressions > 0) return row.date;
  }
  return null;
}

export function shouldShowSparseSymbols(rows: ReadonlyArray<SearchTimeSeriesPoint>): boolean {
  if (rows.length === 0) return false;
  return countActiveDays(rows) <= 14;
}

export function formatComparisonDelta(
  current: number | null,
  previous: number | null,
  metric: SearchChartMetricKey,
): string {
  if (
    current == null ||
    previous == null ||
    !Number.isFinite(current) ||
    !Number.isFinite(previous)
  ) {
    return 'n/a';
  }
  if (metric === 'ctr') {
    const diffPp = (current - previous) * 100;
    if (Math.abs(diffPp) < 0.05) return '0.0 pp';
    return `${diffPp > 0 ? '+' : ''}${diffPp.toFixed(1)} pp`;
  }
  if (metric === 'position') {
    if (previous <= 0 || current <= 0) return 'n/a';
    const diff = current - previous;
    if (Math.abs(diff) < 0.05) return '0.0 pos';
    return `${diff > 0 ? '+' : ''}${diff.toFixed(1)} pos`;
  }
  if (previous <= 0) {
    return current > 0 ? 'new' : '0%';
  }
  const pct = ((current - previous) / previous) * 100;
  if (Math.abs(pct) < 0.05) return '0.0%';
  return `${pct > 0 ? '+' : ''}${pct.toFixed(1)}%`;
}

export function formatMomentumDelta(
  current: number,
  previous: number,
  metric: SearchChartMetricKey,
  hasPreviousWindow: boolean,
): string {
  if (!hasPreviousWindow) return 'Needs 14 reported days';
  if (metric === 'ctr') {
    const diffPp = (current - previous) * 100;
    if (Math.abs(diffPp) < 0.05) return 'Flat vs prior 7 days';
    return `${diffPp > 0 ? '+' : ''}${diffPp.toFixed(1)} pp vs prior 7 days`;
  }
  if (metric === 'position') {
    if (previous <= 0) return current > 0 ? 'New signal' : 'No change';
    if (current <= 0) return 'No reported position';
    const diff = previous - current;
    if (Math.abs(diff) < 0.05) return 'Flat vs prior 7 days';
    return `${diff > 0 ? '+' : ''}${diff.toFixed(1)} pos ${diff > 0 ? 'better' : 'lower'} vs prior 7 days`;
  }
  if (previous <= 0) return current > 0 ? 'New signal' : 'No change';
  const pct = ((current - previous) / previous) * 100;
  if (Math.abs(pct) < 0.05) return 'Flat vs prior 7 days';
  return `${pct > 0 ? '+' : ''}${pct.toFixed(1)}% vs prior 7 days`;
}

export type RecentMomentumSummary = {
  recentDays: number;
  recentValue: number;
  previousValue: number | null;
  hasCompleteBaseline: boolean;
  /** @deprecated Alias for hasCompleteBaseline. */
  hasPreviousWindow: boolean;
  deltaDetail: string;
  peak: SearchTimeSeriesPoint | null;
  peakValue: number | null;
  activeDays: number;
  activeSince: string | null;
};

export function computeRecentMomentum(
  rows: ReadonlyArray<SearchTimeSeriesPoint>,
  metric: SearchChartMetricKey,
): RecentMomentumSummary {
  const recentRows = rows.slice(-7);
  const recentDays = recentRows.length;
  const hasCompleteBaseline = rows.length >= 14;
  const previousRows = hasCompleteBaseline ? rows.slice(-14, -7) : [];
  const recentValue = aggregateSearchMetric(recentRows, metric);
  const previousValue = hasCompleteBaseline ? aggregateSearchMetric(previousRows, metric) : null;
  const deltaDetail =
    hasCompleteBaseline && previousValue != null
      ? formatMomentumDelta(recentValue, previousValue, metric, true)
      : 'Needs 14 reported days';

  const pickBest = (candidates: ReadonlyArray<SearchTimeSeriesPoint>) => {
    let best: SearchTimeSeriesPoint | null = null;
    let bestValue: number | null = null;
    for (const row of candidates) {
      const value = metricPointValue(row, metric);
      if (value == null) continue;
      if (metric !== 'position' && value <= 0) continue;
      if (best === null || bestValue === null) {
        best = row;
        bestValue = value;
        continue;
      }
      const isBetter = metric === 'position' ? value < bestValue : value > bestValue;
      if (isBetter) {
        best = row;
        bestValue = value;
      }
    }
    return { best, bestValue };
  };

  let { best, bestValue } = pickBest(recentRows);
  if (!best) {
    ({ best, bestValue } = pickBest(rows));
  }

  return {
    recentDays,
    recentValue,
    previousValue,
    hasCompleteBaseline,
    hasPreviousWindow: hasCompleteBaseline,
    deltaDetail,
    peak: best,
    peakValue: bestValue,
    activeDays: countActiveDays(rows),
    activeSince: getActiveSinceDate(rows),
  };
}

const MS_PER_DAY = 86_400_000;

function parseUtcDateMs(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const ms = Date.UTC(year, month - 1, day);
  if (!Number.isFinite(ms)) return null;
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return ms;
}

function formatUtcDate(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Align previous-period observations to current rows by UTC calendar-day offset.
 * Missing dates in either period produce `null` instead of shifting later days.
 */
export function alignPreviousRowsByCalendarDay(
  rows: ReadonlyArray<SearchTimeSeriesPoint>,
  previousRows: ReadonlyArray<SearchTimeSeriesPoint>,
  currentStartDate?: string,
  previousStartDate?: string,
): Array<SearchTimeSeriesPoint | null> {
  if (rows.length === 0 || previousRows.length === 0) {
    return rows.map(() => null);
  }
  const curStartMs = parseUtcDateMs(currentStartDate ?? rows[0].date);
  const prevStartMs = parseUtcDateMs(previousStartDate ?? previousRows[0].date);
  if (curStartMs == null || prevStartMs == null) {
    return rows.map(() => null);
  }

  const prevByDate = new Map<string, SearchTimeSeriesPoint>();
  for (const prev of previousRows) {
    const ms = parseUtcDateMs(prev.date);
    if (ms != null) {
      prevByDate.set(formatUtcDate(ms), prev);
    }
  }

  return rows.map((row) => {
    const rowMs = parseUtcDateMs(row.date);
    if (rowMs == null) return null;
    const offsetDays = Math.round((rowMs - curStartMs) / MS_PER_DAY);
    const targetPrevDate = formatUtcDate(prevStartMs + offsetDays * MS_PER_DAY);
    return prevByDate.get(targetPrevDate) ?? null;
  });
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return hex;
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);
  if (![r, g, b].every(Number.isFinite)) return hex;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function escapeHtml(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function buildSearchChartOption({
  rows,
  previousRows = [],
  currentStartDate,
  previousStartDate,
  activeMetrics,
  engine,
  compareEnabled,
}: {
  rows: ReadonlyArray<SearchTimeSeriesPoint>;
  previousRows?: ReadonlyArray<SearchTimeSeriesPoint>;
  currentStartDate?: string;
  previousStartDate?: string;
  activeMetrics: ReadonlyArray<SearchChartMetricKey>;
  engine: SearchEngineTone;
  compareEnabled: boolean;
}): ArcopsEChartOption {
  const palette = SEARCH_ENGINE_PALETTES[engine];
  const primaryMetric = activeMetrics[0] ?? 'clicks';
  const secondaryMetric = activeMetrics[1];
  const hasSecondary = Boolean(secondaryMetric);
  const showCompare = compareEnabled && previousRows.length > 0;
  const alignedPrevious = showCompare
    ? alignPreviousRowsByCalendarDay(rows, previousRows, currentStartDate, previousStartDate)
    : [];
  const showSymbols = shouldShowSparseSymbols(rows);

  const primaryDef = getSearchMetricDefinition(primaryMetric);
  const secondaryDef = secondaryMetric ? getSearchMetricDefinition(secondaryMetric) : null;

  const yAxes: Record<string, unknown>[] = [
    {
      type: 'value',
      inverse: primaryDef.inverse,
      min: primaryDef.inverse ? undefined : 0,
      splitLine: { lineStyle: { color: 'var(--border-soft)' } },
      axisLabel: {
        color: 'var(--text-2)',
        formatter: (value: number) => primaryDef.axisFormatter(value),
      },
    },
  ];

  if (secondaryDef) {
    yAxes.push({
      type: 'value',
      position: 'right',
      inverse: secondaryDef.inverse,
      min: secondaryDef.inverse ? undefined : 0,
      splitLine: { show: false },
      axisLabel: {
        color: 'var(--text-2)',
        formatter: (value: number) => secondaryDef.axisFormatter(value),
      },
    });
  }

  const series: Record<string, unknown>[] = [
    {
      type: 'line',
      name: primaryDef.label,
      yAxisIndex: 0,
      data: rows.map((row) => metricPointValue(row, primaryMetric)),
      smooth: true,
      showSymbol: showSymbols,
      symbolSize: 5,
      connectNulls: primaryDef.inverse,
      lineStyle: { color: palette.primary, width: 2 },
      itemStyle: { color: palette.primary },
      areaStyle: {
        color: {
          type: 'linear',
          x: 0,
          y: 0,
          x2: 0,
          y2: 1,
          colorStops: [
            { offset: 0, color: hexToRgba(palette.primary, 0.1) },
            { offset: 1, color: hexToRgba(palette.primary, 0.01) },
          ],
        },
      },
      z: 3,
    },
  ];

  if (showCompare) {
    series.push({
      type: 'line',
      name: `${primaryDef.label} (prev)`,
      yAxisIndex: 0,
      data: alignedPrevious.map((prev) => (prev ? metricPointValue(prev, primaryMetric) : null)),
      smooth: true,
      showSymbol: false,
      connectNulls: false,
      lineStyle: { color: palette.primary, width: 1.5, type: 'dashed', opacity: 0.45 },
      itemStyle: { color: palette.primary },
      z: 1,
    });
  }

  if (secondaryDef && secondaryMetric) {
    series.push({
      type: 'line',
      name: secondaryDef.label,
      yAxisIndex: 1,
      data: rows.map((row) => metricPointValue(row, secondaryMetric)),
      smooth: true,
      showSymbol: showSymbols,
      symbolSize: 5,
      connectNulls: secondaryDef.inverse,
      lineStyle: { color: palette.secondary, width: 1.9 },
      itemStyle: { color: palette.secondary },
      z: 2,
    });

    if (showCompare) {
      series.push({
        type: 'line',
        name: `${secondaryDef.label} (prev)`,
        yAxisIndex: 1,
        data: alignedPrevious.map((prev) =>
          prev ? metricPointValue(prev, secondaryMetric) : null,
        ),
        smooth: true,
        showSymbol: false,
        connectNulls: false,
        lineStyle: { color: palette.secondary, width: 1.4, type: 'dashed', opacity: 0.42 },
        itemStyle: { color: palette.secondary },
        z: 1,
      });
    }
  }

  const metricMeta: Array<{
    key: SearchChartMetricKey;
    def: SearchMetricDefinition;
    color: string;
  }> = [
    { key: primaryMetric, def: primaryDef, color: palette.primary },
    ...(secondaryDef && secondaryMetric
      ? [{ key: secondaryMetric, def: secondaryDef, color: palette.secondary }]
      : []),
  ];

  return {
    grid: {
      top: 18,
      right: hasSecondary ? 56 : 20,
      bottom: 26,
      left: 52,
    },
    tooltip: {
      trigger: 'axis',
      axisPointer: trendAxisPointer(),
      borderColor: 'var(--border-strong)',
      backgroundColor: 'var(--surface)',
      textStyle: { color: 'var(--text)', fontSize: 12 },
      formatter: (rawParams: unknown) => {
        const list = Array.isArray(rawParams) ? rawParams : [];
        const first = list[0] as { dataIndex?: number } | undefined;
        const idx = typeof first?.dataIndex === 'number' ? first.dataIndex : -1;
        const current = rows[idx];
        if (!current) return '';
        const prev = showCompare ? alignedPrevious[idx] : null;

        const heading = escapeHtml(formatChartLabel(current.date));
        const subHeading = prev
          ? `<div style="color:#737373;font-size:11px;margin-top:1px;">vs ${escapeHtml(formatChartLabel(prev.date))}</div>`
          : '';

        const lines = metricMeta.map(({ key, def, color }) => {
          const curVal = metricPointValue(current, key);
          const curFormatted = curVal == null ? 'n/a' : def.valueFormatter(curVal);
          let compareHtml = '';
          if (showCompare && prev) {
            const prevVal = metricPointValue(prev, key);
            const prevFormatted = prevVal == null ? 'n/a' : def.valueFormatter(prevVal);
            const deltaText = formatComparisonDelta(curVal, prevVal, key);
            compareHtml = `<span style="color:#737373;font-size:11px;margin-left:8px;">prev ${escapeHtml(prevFormatted)} · ${escapeHtml(deltaText)}</span>`;
          }
          return `<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:5px;">
            <span style="display:inline-flex;align-items:center;gap:6px;">
              <span style="width:8px;height:8px;border-radius:999px;background:${color};display:inline-block;"></span>
              <span>${escapeHtml(def.shortLabel)}</span>
            </span>
            <span style="font-variant-numeric:tabular-nums;font-weight:600;">${escapeHtml(curFormatted)}${compareHtml}</span>
          </div>`;
        });

        return `<div style="padding:2px 4px;min-width:168px;">
          <div style="font-weight:600;font-size:12px;">${heading}</div>
          ${subHeading}
          ${lines.join('')}
        </div>`;
      },
    },
    xAxis: {
      type: 'category',
      data: rows.map((row) => row.date),
      axisLine: { show: false },
      axisTick: { show: false },
      axisLabel: {
        color: 'var(--text-2)',
        hideOverlap: true,
        formatter: (value: string) => formatChartDate(value),
      },
    },
    yAxis: yAxes.length === 1 ? yAxes[0] : yAxes,
    series,
  };
}

export function SearchKpiToggleStrip({
  items,
  activeMetrics,
  onToggleMetric,
  engine,
  ariaLabel = 'Search metrics',
}: {
  items: ReadonlyArray<SearchKpiItem>;
  activeMetrics: ReadonlyArray<SearchChartMetricKey>;
  onToggleMetric: (metric: SearchChartMetricKey) => void;
  engine: SearchEngineTone;
  ariaLabel?: string;
}) {
  const palette = SEARCH_ENGINE_PALETTES[engine];
  return (
    <div className="search-kpi-strip" role="group" aria-label={ariaLabel}>
      {items.map((item) => {
        if (!item.metric) {
          return (
            <div className="search-kpi-card is-static" key={item.label}>
              <div className="search-kpi-label">
                <span>{item.label}</span>
              </div>
              <div className="search-kpi-value">{item.value}</div>
              {item.detail && (
                <div
                  className={`search-kpi-detail${item.tone === 'positive' ? ' dashboard-tone-positive' : item.tone === 'warning' ? ' dashboard-tone-warning' : ''}`}
                >
                  {item.detail}
                </div>
              )}
            </div>
          );
        }

        const slotIndex = activeMetrics.indexOf(item.metric);
        const isActive = slotIndex !== -1;
        const seriesColor =
          slotIndex === 0 ? palette.primary : slotIndex === 1 ? palette.secondary : undefined;
        const metricKey = item.metric;

        return (
          <button
            type="button"
            className={`search-kpi-card is-toggle${isActive ? ' is-active' : ''}`}
            aria-pressed={isActive}
            onClick={() => onToggleMetric(metricKey)}
            key={item.label}
          >
            {isActive && seriesColor && (
              <span
                className="search-kpi-accent-bar"
                style={{ backgroundColor: seriesColor }}
                aria-hidden="true"
              />
            )}
            <div className="search-kpi-label">
              {seriesColor ? (
                <span
                  className="search-kpi-swatch"
                  style={{ backgroundColor: seriesColor }}
                  aria-hidden="true"
                />
              ) : (
                <span className="search-kpi-swatch is-inactive" aria-hidden="true" />
              )}
              <span>{item.label}</span>
            </div>
            <div className="search-kpi-value">{item.value}</div>
            {item.detail && (
              <div
                className={`search-kpi-detail${item.tone === 'positive' ? ' dashboard-tone-positive' : item.tone === 'warning' ? ' dashboard-tone-warning' : ''}`}
              >
                {item.detail}
              </div>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function SearchCompareToggle({
  checked,
  onChange,
  label = 'Compare',
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
}) {
  return (
    <button
      type="button"
      className={`search-compare-toggle${checked ? ' is-active' : ''}`}
      aria-pressed={checked}
      onClick={() => onChange(!checked)}
    >
      <span className="search-compare-dash" aria-hidden="true" />
      <span>{label}</span>
    </button>
  );
}

export function SearchActiveLegend({
  activeMetrics,
  engine,
  comparing,
}: {
  activeMetrics: ReadonlyArray<SearchChartMetricKey>;
  engine: SearchEngineTone;
  comparing: boolean;
}) {
  const palette = SEARCH_ENGINE_PALETTES[engine];
  return (
    <div className="search-chart-legend" aria-hidden="true">
      {activeMetrics.map((metric, idx) => {
        const def = getSearchMetricDefinition(metric);
        const color = idx === 0 ? palette.primary : palette.secondary;
        return (
          <span className="search-chart-legend-item" key={metric}>
            <span className="search-kpi-swatch" style={{ backgroundColor: color }} />
            <span>{def.shortLabel}</span>
          </span>
        );
      })}
      {comparing && (
        <span className="search-chart-legend-item is-muted">
          <span className="search-compare-dash" />
          <span>Prev period</span>
        </span>
      )}
    </div>
  );
}

export type SearchPerformanceChartProps = {
  rows: ReadonlyArray<SearchTimeSeriesPoint>;
  previousRows?: ReadonlyArray<SearchTimeSeriesPoint>;
  /** Exact inclusive period start (YYYY-MM-DD) for aligning Compare overlays across gaps. */
  currentStartDate?: string;
  /** Exact inclusive previous-period start (YYYY-MM-DD) for aligning Compare overlays across gaps. */
  previousStartDate?: string;
  activeMetrics: ReadonlyArray<SearchChartMetricKey>;
  availableMetrics?: ReadonlyArray<SearchChartMetricKey>;
  engine: SearchEngineTone;
  compareEnabled?: boolean;
  onCompareChange?: (enabled: boolean) => void;
  ariaLabel: string;
  railAriaLabel?: string;
  railKicker?: string;
  extraInsight?: SearchInsightItem;
  emptyMessage?: string;
  showInlineToolbar?: boolean;
};

export function SearchPerformanceChart({
  rows,
  previousRows = [],
  currentStartDate,
  previousStartDate,
  activeMetrics,
  availableMetrics = ['clicks', 'impressions', 'ctr', 'position'],
  engine,
  compareEnabled: controlledCompare,
  onCompareChange,
  ariaLabel,
  railAriaLabel,
  railKicker = 'Recent signal',
  extraInsight,
  emptyMessage = 'No data in this period.',
  showInlineToolbar = false,
}: SearchPerformanceChartProps) {
  const [uncontrolledCompare, setUncontrolledCompare] = useState(false);
  const canCompare = previousRows.length > 0;
  const compareEnabled = canCompare && (controlledCompare ?? uncontrolledCompare);
  const handleCompareChange = (next: boolean) => {
    if (onCompareChange) onCompareChange(next);
    else setUncontrolledCompare(next);
  };

  const normalizedMetrics = useMemo(
    () => normalizeActiveMetrics(activeMetrics, availableMetrics),
    [activeMetrics, availableMetrics],
  );
  const primaryMetric = normalizedMetrics[0] ?? 'clicks';
  const primaryDef = getSearchMetricDefinition(primaryMetric);

  const option = useMemo(
    () =>
      buildSearchChartOption({
        rows,
        previousRows,
        currentStartDate,
        previousStartDate,
        activeMetrics: normalizedMetrics,
        engine,
        compareEnabled,
      }),
    [
      rows,
      previousRows,
      currentStartDate,
      previousStartDate,
      normalizedMetrics,
      engine,
      compareEnabled,
    ],
  );

  const momentum = useMemo(() => computeRecentMomentum(rows, primaryMetric), [rows, primaryMetric]);

  if (rows.length === 0) {
    return <ChartEmpty>{emptyMessage}</ChartEmpty>;
  }

  const resolvedExtraInsight: SearchInsightItem = extraInsight ?? {
    label: momentum.activeSince ? 'Active since' : 'Reported days',
    value: momentum.activeSince ? formatChartDate(momentum.activeSince) : 'None',
    detail:
      momentum.activeDays > 0
        ? `${formatCount(momentum.activeDays)} active ${momentum.activeDays === 1 ? 'day' : 'days'} in range`
        : 'No non-zero traffic reported',
  };

  return (
    <div className="search-performance-body">
      {showInlineToolbar && (
        <div className="search-chart-toolbar">
          <SearchActiveLegend
            activeMetrics={normalizedMetrics}
            engine={engine}
            comparing={compareEnabled}
          />
          {canCompare && (
            <SearchCompareToggle checked={compareEnabled} onChange={handleCompareChange} />
          )}
        </div>
      )}
      <div className="search-chart-stage">
        <ArcopsEChart className="search-performance-echart" option={option} ariaLabel={ariaLabel} />
      </div>
      <aside className="search-insights-strip" aria-label={railAriaLabel ?? railKicker}>
        <div className="search-insights-cell">
          <span>
            {momentum.recentDays > 0 && momentum.recentDays < 7
              ? `Last ${momentum.recentDays} reported ${momentum.recentDays === 1 ? 'day' : 'days'}`
              : 'Last 7 reported days'}
          </span>
          <strong>{primaryDef.summaryFormatter(momentum.recentValue)}</strong>
          <small>{primaryDef.label}</small>
        </div>
        <div className="search-insights-cell">
          <span>Previous 7 days</span>
          <strong>
            {momentum.hasCompleteBaseline && momentum.previousValue != null
              ? primaryDef.summaryFormatter(momentum.previousValue)
              : 'Unavailable'}
          </strong>
          <small>{momentum.deltaDetail}</small>
        </div>
        <div className="search-insights-cell">
          <span>{primaryMetric === 'position' ? 'Best day' : 'Strongest day'}</span>
          <strong>
            {momentum.peakValue != null ? primaryDef.summaryFormatter(momentum.peakValue) : 'n/a'}
          </strong>
          <small>{momentum.peak ? formatChartLabel(momentum.peak.date) : 'No reported data'}</small>
        </div>
        <div className="search-insights-cell">
          <span>{resolvedExtraInsight.label}</span>
          <strong>{resolvedExtraInsight.value}</strong>
          <small>{resolvedExtraInsight.detail}</small>
        </div>
      </aside>
    </div>
  );
}

export type SearchPerformanceSectionProps = {
  items: ReadonlyArray<SearchKpiItem>;
  rows: ReadonlyArray<SearchTimeSeriesPoint>;
  previousRows?: ReadonlyArray<SearchTimeSeriesPoint>;
  currentStartDate?: string;
  previousStartDate?: string;
  availableMetrics: ReadonlyArray<SearchChartMetricKey>;
  defaultActiveMetrics?: ReadonlyArray<SearchChartMetricKey>;
  engine: SearchEngineTone;
  ariaLabel: string;
  railAriaLabel?: string;
  railKicker?: string;
  extraInsight?: SearchInsightItem;
  emptyMessage?: string;
};

export function SearchPerformanceSection({
  items,
  rows,
  previousRows = [],
  currentStartDate,
  previousStartDate,
  availableMetrics,
  defaultActiveMetrics = ['clicks', 'impressions'],
  engine,
  ariaLabel,
  railAriaLabel,
  railKicker,
  extraInsight,
  emptyMessage,
}: SearchPerformanceSectionProps) {
  const [activeMetrics, setActiveMetrics] = useState<SearchChartMetricKey[]>(() =>
    normalizeActiveMetrics(defaultActiveMetrics, availableMetrics),
  );
  const [compareEnabled, setCompareEnabled] = useState(false);

  return (
    <div className="search-performance-section">
      <SearchKpiToggleStrip
        items={items}
        activeMetrics={activeMetrics}
        engine={engine}
        onToggleMetric={(metric) =>
          setActiveMetrics((current) => toggleActiveMetrics(current, metric, availableMetrics))
        }
      />
      <SearchPerformanceChart
        rows={rows}
        previousRows={previousRows}
        currentStartDate={currentStartDate}
        previousStartDate={previousStartDate}
        activeMetrics={activeMetrics}
        availableMetrics={availableMetrics}
        engine={engine}
        compareEnabled={compareEnabled}
        onCompareChange={setCompareEnabled}
        ariaLabel={ariaLabel}
        railAriaLabel={railAriaLabel}
        railKicker={railKicker}
        extraInsight={extraInsight}
        emptyMessage={emptyMessage}
        showInlineToolbar
      />
    </div>
  );
}
