import { describe, expect, it } from 'bun:test';

import { trendGranularity } from '@/lib/trend-granularity';

describe('trendGranularity', () => {
  it('keeps daily buckets for short ranges', () => {
    expect(trendGranularity({ from: '2026-08-01', to: '2026-08-07' })).toBe('day');
    expect(trendGranularity({ from: '2026-07-01', to: '2026-07-30' })).toBe('day');
  });

  it('uses daily buckets at the 45-day boundary', () => {
    expect(trendGranularity({ from: '2026-06-16', to: '2026-07-30' })).toBe('day');
    expect(trendGranularity({ from: '2026-06-15', to: '2026-07-30' })).toBe('week');
  });

  it('switches to weekly buckets for quarter-length ranges', () => {
    expect(trendGranularity({ from: '2026-05-01', to: '2026-07-30' })).toBe('week');
  });

  it('switches to monthly buckets for year-length ranges', () => {
    expect(trendGranularity({ from: '2025-08-01', to: '2026-07-30' })).toBe('month');
  });

  it('uses weekly buckets at the 186-day boundary', () => {
    expect(trendGranularity({ from: '2026-01-26', to: '2026-07-30' })).toBe('week');
    expect(trendGranularity({ from: '2026-01-25', to: '2026-07-30' })).toBe('month');
  });

  it('treats single-day ranges as daily', () => {
    expect(trendGranularity({ from: '2026-08-09', to: '2026-08-09' })).toBe('day');
  });
});
