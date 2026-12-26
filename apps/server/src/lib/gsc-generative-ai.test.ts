import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'bun:test';

import { resolveGscDateRange } from './gsc-date-range';
import {
  bisectDateRange,
  buildGenerativeAiSummary,
  buildSearchAnalyticsBody,
  computeShare,
  GSC_GENERATIVE_AI_AVAILABLE_FROM,
  maxIsoDate,
  minIsoDate,
  splitDateRange,
} from './gsc-generative-ai';

const gscLibSource = readFileSync(resolve(import.meta.dir, './gsc.ts'), 'utf8');

describe('GSC generativeAi summary helpers', () => {
  it('computes bounded shares without NaN or division by zero', () => {
    expect(computeShare(0, 0)).toBe(0);
    expect(computeShare(10, 0)).toBe(0);
    expect(computeShare(-5, 100)).toBe(0);
    expect(computeShare(25, 100)).toBe(0.25);
    expect(computeShare(120, 100)).toBe(1);
    expect(computeShare(Number.NaN, 100)).toBe(0);
  });

  it('builds isolated AI Search summary without mutating overall totals', () => {
    const summary = buildGenerativeAiSummary({
      totalsRow: {
        clicks: '12',
        clicks_prev: '8',
        impressions: '240',
        impressions_prev: '200',
      },
      overallClicks: 60,
      overallImpressions: 1200,
      hasSyncedData: true,
      timeSeries: [
        { date: '2026-12-10', clicks: '3', impressions: '60', ctr: '0.05' },
        { date: '2026-12-11', clicks: '0', impressions: '0', ctr: '0' },
      ],
      previousTimeSeries: [{ date: '2026-11-10', clicks: '2', impressions: '40', ctr: '0.05' }],
      topPages: [
        {
          page: 'https://studio.example.com/',
          clicks: '10',
          clicks_prev: '14',
          impressions: '180',
          impressions_prev: '210',
          ctr: '0.0555',
        },
      ],
    });

    expect(summary.hasSyncedData).toBe(true);
    expect(summary.availableFrom).toBe(GSC_GENERATIVE_AI_AVAILABLE_FROM);
    expect(summary.totals).toEqual({
      clicks: 12,
      clicks_prev: 8,
      impressions: 240,
      impressions_prev: 200,
      avg_ctr: 0.05,
      avg_ctr_prev: 0.04,
      clicks_share: 0.2,
      impressions_share: 0.2,
    });
    expect(summary.timeSeries).toEqual([
      { date: '2026-12-10', clicks: 3, impressions: 60, ctr: 0.05 },
      { date: '2026-12-11', clicks: 0, impressions: 0, ctr: 0 },
    ]);
    expect(summary.previousTimeSeries).toEqual([
      { date: '2026-11-10', clicks: 2, impressions: 40, ctr: 0.05 },
    ]);
    expect(summary.topPages).toEqual([
      {
        page: 'https://studio.example.com/',
        clicks: 10,
        clicks_prev: 14,
        impressions: 180,
        impressions_prev: 210,
        delta_clicks: -4,
        ctr: 0.0555,
      },
    ]);
  });

  it('returns zeroed metrics when no AI rows have been synced', () => {
    const summary = buildGenerativeAiSummary({
      totalsRow: null,
      overallClicks: 100,
      overallImpressions: 1000,
      hasSyncedData: false,
      timeSeries: [],
      topPages: [],
    });

    expect(summary.hasSyncedData).toBe(false);
    expect(summary.previousTimeSeries).toEqual([]);
    expect(summary.totals).toEqual({
      clicks: 0,
      clicks_prev: 0,
      impressions: 0,
      impressions_prev: 0,
      avg_ctr: 0,
      avg_ctr_prev: 0,
      clicks_share: 0,
      impressions_share: 0,
    });
  });
});

describe('buildSearchAnalyticsBody scope and pagination parameters', () => {
  it('omits scope, type, and startRow by default', () => {
    expect(
      buildSearchAnalyticsBody({
        startDate: '2026-12-01',
        endDate: '2026-12-10',
        dimensions: ['date'],
        rowLimit: 1000,
        startRow: 0,
      }),
    ).toEqual({
      startDate: '2026-12-01',
      endDate: '2026-12-10',
      dimensions: ['date'],
      rowLimit: 1000,
      dataState: 'final',
    });
  });

  it('sets scope=generativeAi with default type=web and includes positive startRow', () => {
    expect(
      buildSearchAnalyticsBody({
        startDate: '2026-12-01',
        endDate: '2026-12-10',
        dimensions: ['date', 'page'],
        rowLimit: 25000,
        startRow: 25000,
        scope: 'generativeAi',
      }),
    ).toEqual({
      startDate: '2026-12-01',
      endDate: '2026-12-10',
      dimensions: ['date', 'page'],
      rowLimit: 25000,
      startRow: 25000,
      dataState: 'final',
      scope: 'generativeAi',
      type: 'web',
    });
  });

  it('preserves explicit type override when scope is specified', () => {
    expect(
      buildSearchAnalyticsBody({
        startDate: '2026-12-01',
        endDate: '2026-12-10',
        dimensions: ['date', 'page'],
        rowLimit: 25000,
        scope: 'generativeAi',
        type: 'discover',
      }),
    ).toEqual({
      startDate: '2026-12-01',
      endDate: '2026-12-10',
      dimensions: ['date', 'page'],
      rowLimit: 25000,
      dataState: 'final',
      scope: 'generativeAi',
      type: 'discover',
    });
  });
});

describe('date window helpers', () => {
  it('clamps start date to generativeAi availability floor and picks earlier watermark', () => {
    expect(maxIsoDate('2025-12-20', GSC_GENERATIVE_AI_AVAILABLE_FROM)).toBe('2026-05-18');
    expect(maxIsoDate('2026-12-01', GSC_GENERATIVE_AI_AVAILABLE_FROM)).toBe('2026-12-01');
    expect(minIsoDate('2026-12-10', '2026-12-18')).toBe('2026-12-10');
    expect(minIsoDate('2026-12-20', '2026-12-18')).toBe('2026-12-18');
  });

  it('bisects multi-day ranges cleanly and returns null for single days', () => {
    expect(bisectDateRange('2026-12-10', '2026-12-10')).toBeNull();
    expect(bisectDateRange('2026-12-10', '2026-12-09')).toBeNull();
    expect(bisectDateRange('2026-12-10', '2026-12-11')).toEqual([
      { startDate: '2026-12-10', endDate: '2026-12-10' },
      { startDate: '2026-12-11', endDate: '2026-12-11' },
    ]);
    expect(bisectDateRange('2026-12-01', '2026-12-05')).toEqual([
      { startDate: '2026-12-01', endDate: '2026-12-02' },
      { startDate: '2026-12-03', endDate: '2026-12-05' },
    ]);
  });

  it('splits inclusive date ranges into contiguous non-overlapping chunks', () => {
    expect(splitDateRange('2026-12-10', '2026-12-01', 30)).toEqual([]);
    expect(splitDateRange('2026-05-18', '2026-05-18', 30)).toEqual([
      { startDate: '2026-05-18', endDate: '2026-05-18' },
    ]);
    expect(splitDateRange('2026-05-18', '2026-07-20', 30)).toEqual([
      { startDate: '2026-05-18', endDate: '2026-06-16' },
      { startDate: '2026-06-17', endDate: '2026-07-16' },
      { startDate: '2026-07-17', endDate: '2026-07-20' },
    ]);
  });
  it('resolves inclusive previousTo abutting current from', () => {
    const custom = resolveGscDateRange({ from: '2026-12-08', to: '2026-12-14' });
    expect(custom.from).toBe('2026-12-08');
    expect(custom.to).toBe('2026-12-14');
    expect(custom.previousFrom).toBe('2026-12-01');
    expect(custom.previousTo).toBe('2026-12-07');
    expect(custom.previousToExclusive).toBe('2026-12-08');
  });
});

describe('GSC cache cleanup contract', () => {
  it('deletes gscDailyAiTotals and gscDailyAiPages in unlinkSite, disconnectSiteGsc, and property switches', () => {
    const overallDeletes = gscLibSource.match(/\.delete\(gscDailyTotals\)/g)?.length ?? 0;
    const aiTotalsDeletes = gscLibSource.match(/\.delete\(gscDailyAiTotals\)/g)?.length ?? 0;
    const aiPagesDeletes = gscLibSource.match(/\.delete\(gscDailyAiPages\)/g)?.length ?? 0;
    expect(overallDeletes).toBeGreaterThanOrEqual(2);
    expect(aiTotalsDeletes).toBeGreaterThanOrEqual(overallDeletes + 1);
    expect(aiPagesDeletes).toBe(aiTotalsDeletes);
  });
});
