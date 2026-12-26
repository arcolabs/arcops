import { describe, expect, it } from 'bun:test';

import {
  aggregateSearchMetric,
  alignPreviousRowsByCalendarDay,
  buildSearchChartOption,
  computeRecentMomentum,
  countActiveDays,
  formatComparisonDelta,
  getActiveSinceDate,
  normalizeActiveMetrics,
  shouldShowSparseSymbols,
  toggleActiveMetrics,
  type SearchTimeSeriesPoint,
} from './search-performance-chart';

function makeRows(count: number, startDay = 1): SearchTimeSeriesPoint[] {
  return Array.from({ length: count }, (_, idx) => {
    const day = String(startDay + idx).padStart(2, '0');
    return {
      date: `2026-12-${day}`,
      clicks: idx + 1,
      impressions: (idx + 1) * 100,
      ctr: 0.01,
      position: 10 + (idx % 5),
    };
  });
}

describe('toggleActiveMetrics', () => {
  it('keeps at least one active metric when toggling the sole active metric', () => {
    expect(toggleActiveMetrics(['clicks'], 'clicks')).toEqual(['clicks']);
  });

  it('adds a second metric when only one is active', () => {
    expect(toggleActiveMetrics(['clicks'], 'impressions')).toEqual(['clicks', 'impressions']);
  });

  it('removes one metric when two are active', () => {
    expect(toggleActiveMetrics(['clicks', 'impressions'], 'clicks')).toEqual(['impressions']);
    expect(toggleActiveMetrics(['clicks', 'impressions'], 'impressions')).toEqual(['clicks']);
  });

  it('replaces the oldest metric when adding a third metric', () => {
    expect(toggleActiveMetrics(['clicks', 'impressions'], 'position')).toEqual([
      'impressions',
      'position',
    ]);
  });

  it('ignores metrics not in available list', () => {
    expect(toggleActiveMetrics(['clicks'], 'position', ['clicks', 'impressions', 'ctr'])).toEqual([
      'clicks',
    ]);
  });
});

describe('normalizeActiveMetrics', () => {
  it('filters invalid metrics and falls back to defaults', () => {
    expect(normalizeActiveMetrics(['position'], ['clicks', 'impressions', 'ctr'])).toEqual([
      'clicks',
      'impressions',
    ]);
    expect(normalizeActiveMetrics(['clicks', 'clicks', 'ctr'], ['clicks', 'ctr'])).toEqual([
      'clicks',
      'ctr',
    ]);
  });
});

describe('aggregateSearchMetric', () => {
  const rows: SearchTimeSeriesPoint[] = [
    { date: '2026-12-01', clicks: 10, impressions: 100, ctr: 0.1, position: 2 },
    { date: '2026-12-02', clicks: 30, impressions: 900, ctr: 0.0333, position: 10 },
  ];

  it('sums clicks and impressions', () => {
    expect(aggregateSearchMetric(rows, 'clicks')).toBe(40);
    expect(aggregateSearchMetric(rows, 'impressions')).toBe(1000);
  });

  it('computes impression-weighted CTR and position', () => {
    expect(aggregateSearchMetric(rows, 'ctr')).toBeCloseTo(0.04, 6);
    expect(aggregateSearchMetric(rows, 'position')).toBeCloseTo((2 * 100 + 10 * 900) / 1000, 6);
  });
});

describe('sparse data helpers', () => {
  it('detects active days and activeSince cleanly', () => {
    const sparse: SearchTimeSeriesPoint[] = [
      { date: '2026-12-01', clicks: 0, impressions: 0, ctr: 0, position: 0 },
      { date: '2026-12-02', clicks: 0, impressions: 12, ctr: 0, position: 8.4 },
      { date: '2026-12-03', clicks: 2, impressions: 20, ctr: 0.1, position: 5.2 },
    ];
    expect(countActiveDays(sparse)).toBe(2);
    expect(getActiveSinceDate(sparse)).toBe('2026-12-02');
    expect(shouldShowSparseSymbols(sparse)).toBe(true);
  });

  it('disables symbols when active days exceed 14', () => {
    expect(shouldShowSparseSymbols(makeRows(20))).toBe(false);
    expect(shouldShowSparseSymbols(makeRows(14))).toBe(true);
  });
});

describe('formatComparisonDelta', () => {
  it('formats percent, pp, and position deltas accurately', () => {
    expect(formatComparisonDelta(120, 100, 'clicks')).toBe('+20.0%');
    expect(formatComparisonDelta(0.045, 0.03, 'ctr')).toBe('+1.5 pp');
    expect(formatComparisonDelta(4.2, 6.0, 'position')).toBe('-1.8 pos');
    expect(formatComparisonDelta(10, 0, 'clicks')).toBe('new');
    expect(formatComparisonDelta(null, 5, 'clicks')).toBe('n/a');
  });
});

describe('computeRecentMomentum', () => {
  it('compares last 7 reported days against previous 7 reported days', () => {
    const rows = makeRows(14);
    const momentum = computeRecentMomentum(rows, 'clicks');
    expect(momentum.hasPreviousWindow).toBe(true);
    expect(momentum.previousValue).toBe(28);
    expect(momentum.recentValue).toBe(77);
    expect(momentum.peak?.date).toBe('2026-12-14');
    expect(momentum.peakValue).toBe(14);
    expect(momentum.deltaDetail).toBe('+175.0% vs prior 7 days');
  });

  it('requires 14 observations for weekly baseline comparison (5, 8, and 13 days)', () => {
    const constantRows = (count: number): SearchTimeSeriesPoint[] =>
      Array.from({ length: count }, (_, idx) => ({
        date: `2026-12-${String(idx + 1).padStart(2, '0')}`,
        clicks: 10,
        impressions: 100,
        ctr: 0.1,
        position: 5,
      }));

    const five = computeRecentMomentum(constantRows(5), 'clicks');
    expect(five.recentDays).toBe(5);
    expect(five.recentValue).toBe(50);
    expect(five.hasCompleteBaseline).toBe(false);
    expect(five.previousValue).toBeNull();
    expect(five.deltaDetail).toBe('Needs 14 reported days');

    const eight = computeRecentMomentum(constantRows(8), 'clicks');
    expect(eight.recentDays).toBe(7);
    expect(eight.recentValue).toBe(70);
    expect(eight.hasCompleteBaseline).toBe(false);
    expect(eight.previousValue).toBeNull();
    expect(eight.deltaDetail).toBe('Needs 14 reported days');

    const thirteen = computeRecentMomentum(constantRows(13), 'clicks');
    expect(thirteen.recentDays).toBe(7);
    expect(thirteen.recentValue).toBe(70);
    expect(thirteen.hasCompleteBaseline).toBe(false);
    expect(thirteen.previousValue).toBeNull();
    expect(thirteen.deltaDetail).toBe('Needs 14 reported days');

    const fourteen = computeRecentMomentum(constantRows(14), 'clicks');
    expect(fourteen.hasCompleteBaseline).toBe(true);
    expect(fourteen.previousValue).toBe(70);
    expect(fourteen.deltaDetail).toBe('Flat vs prior 7 days');
  });

  it('picks lowest positive value as best day for position', () => {
    const rows: SearchTimeSeriesPoint[] = [
      { date: '2026-12-01', clicks: 1, impressions: 10, ctr: 0.1, position: 0 },
      { date: '2026-12-02', clicks: 2, impressions: 20, ctr: 0.1, position: 12.4 },
      { date: '2026-12-03', clicks: 3, impressions: 30, ctr: 0.1, position: 3.1 },
    ];
    const momentum = computeRecentMomentum(rows, 'position');
    expect(momentum.peak?.date).toBe('2026-12-03');
    expect(momentum.peakValue).toBe(3.1);
  });
});

describe('alignPreviousRowsByCalendarDay', () => {
  it('preserves gaps for missing intermediate dates in previousRows', () => {
    const current: SearchTimeSeriesPoint[] = [
      { date: '2026-12-08', clicks: 10, impressions: 100, ctr: 0.1 },
      { date: '2026-12-09', clicks: 20, impressions: 200, ctr: 0.1 },
      { date: '2026-12-10', clicks: 30, impressions: 300, ctr: 0.1 },
    ];
    const prev: SearchTimeSeriesPoint[] = [
      { date: '2026-12-01', clicks: 5, impressions: 50, ctr: 0.1 },
      { date: '2026-12-03', clicks: 15, impressions: 150, ctr: 0.1 },
    ];
    const aligned = alignPreviousRowsByCalendarDay(current, prev, '2026-12-08', '2026-12-01');
    expect(aligned.map((row) => row?.date ?? null)).toEqual(['2026-12-01', null, '2026-12-03']);
  });

  it('aligns correctly when leading dates are missing in current or previous period', () => {
    const current: SearchTimeSeriesPoint[] = [
      { date: '2026-12-09', clicks: 20, impressions: 200, ctr: 0.1 },
      { date: '2026-12-11', clicks: 40, impressions: 400, ctr: 0.1 },
    ];
    const prev: SearchTimeSeriesPoint[] = [
      { date: '2026-12-02', clicks: 12, impressions: 120, ctr: 0.1 },
      { date: '2026-12-03', clicks: 13, impressions: 130, ctr: 0.1 },
      { date: '2026-12-04', clicks: 14, impressions: 140, ctr: 0.1 },
    ];
    const aligned = alignPreviousRowsByCalendarDay(current, prev, '2026-12-08', '2026-12-01');
    expect(aligned.map((row) => row?.date ?? null)).toEqual(['2026-12-02', '2026-12-04']);
  });

  it('aligns by calendar offset even when explicit start dates are omitted', () => {
    const current: SearchTimeSeriesPoint[] = [
      { date: '2026-12-08', clicks: 10, impressions: 100, ctr: 0.1 },
      { date: '2026-12-09', clicks: 20, impressions: 200, ctr: 0.1 },
      { date: '2026-12-10', clicks: 30, impressions: 300, ctr: 0.1 },
    ];
    const prev: SearchTimeSeriesPoint[] = [
      { date: '2026-12-01', clicks: 5, impressions: 50, ctr: 0.1 },
      { date: '2026-12-03', clicks: 15, impressions: 150, ctr: 0.1 },
    ];
    const aligned = alignPreviousRowsByCalendarDay(current, prev);
    expect(aligned.map((row) => row?.date ?? null)).toEqual(['2026-12-01', null, '2026-12-03']);
  });
});

describe('buildSearchChartOption', () => {
  it('renders dual Y-axes with inverted position axis and no bars or dataZoom', () => {
    const rows = makeRows(20);
    const option = buildSearchChartOption({
      rows,
      activeMetrics: ['clicks', 'position'],
      engine: 'yandex',
      compareEnabled: false,
    }) as Record<string, unknown>;

    expect(option.dataZoom).toBeUndefined();
    const yAxis = option.yAxis as Array<Record<string, unknown>>;
    expect(Array.isArray(yAxis)).toBe(true);
    expect(yAxis.length).toBe(2);
    expect(yAxis[0].inverse).toBe(false);
    expect(yAxis[1].inverse).toBe(true);

    const series = option.series as Array<Record<string, unknown>>;
    expect(series.length).toBe(2);
    expect(series.every((s) => s.type === 'line')).toBe(true);
    expect(series[0].showSymbol).toBe(false);
    expect(series[1].yAxisIndex).toBe(1);
  });

  it('overlays dashed previous period lines aligned by calendar day with connectNulls=false', () => {
    const rows: SearchTimeSeriesPoint[] = [
      { date: '2026-12-08', clicks: 10, impressions: 100, ctr: 0.1, position: 5 },
      { date: '2026-12-09', clicks: 20, impressions: 200, ctr: 0.1, position: 4 },
      { date: '2026-12-10', clicks: 30, impressions: 300, ctr: 0.1, position: 3 },
    ];
    const prev: SearchTimeSeriesPoint[] = [
      { date: '2026-12-01', clicks: 5, impressions: 50, ctr: 0.1, position: 8 },
      { date: '2026-12-03', clicks: 15, impressions: 150, ctr: 0.1, position: 6 },
    ];
    const option = buildSearchChartOption({
      rows,
      previousRows: prev,
      currentStartDate: '2026-12-08',
      previousStartDate: '2026-12-01',
      activeMetrics: ['clicks', 'impressions'],
      engine: 'google',
      compareEnabled: true,
    }) as Record<string, unknown>;

    const series = option.series as Array<Record<string, unknown>>;
    expect(series.length).toBe(4);
    expect(series[0].showSymbol).toBe(true);
    expect(series[0].symbolSize).toBe(5);
    expect((series[1].lineStyle as Record<string, unknown>).type).toBe('dashed');
    expect(series[1].connectNulls).toBe(false);
    expect(series[1].data).toEqual([5, null, 15]);
    expect((series[3].lineStyle as Record<string, unknown>).type).toBe('dashed');
    expect(series[3].connectNulls).toBe(false);
    expect(series[3].data).toEqual([50, null, 150]);

    const tooltip = option.tooltip as { formatter: (params: unknown) => string };
    const dec9Html = tooltip.formatter([{ dataIndex: 1 }]);
    expect(dec9Html).not.toContain('prev ');
    expect(dec9Html).not.toContain('vs ');
    const dec10Html = tooltip.formatter([{ dataIndex: 2 }]);
    expect(dec10Html).toContain('prev 15');
    expect(dec10Html).toContain('+100.0%');
  });
});
