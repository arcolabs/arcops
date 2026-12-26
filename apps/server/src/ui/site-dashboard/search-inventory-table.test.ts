import { describe, expect, it } from 'bun:test';

import {
  defaultSortDirection,
  filterInventoryRows,
  nextSortState,
  paginateInventoryRows,
  sortInventoryRows,
  stepInventoryPage,
  type SearchInventoryItem,
} from './search-inventory-table';

const SAMPLE: SearchInventoryItem[] = [
  {
    id: 'https://example.com/pricing',
    label: '/pricing',
    title: 'https://example.com/pricing',
    clicks: 40,
    impressions: 800,
    ctr: 0.05,
    position: 8.2,
    deltaClicks: 12,
  },
  {
    id: 'https://example.com/docs',
    label: '/docs',
    title: 'https://example.com/docs',
    clicks: 90,
    impressions: 1200,
    ctr: 0.075,
    position: 2.1,
    deltaClicks: -5,
  },
  {
    id: 'https://example.com/blog',
    label: '/blog',
    title: 'https://example.com/blog',
    clicks: 15,
    impressions: 500,
    ctr: 0.03,
    position: null,
    deltaClicks: null,
  },
  {
    id: 'https://example.com/about',
    label: '/about',
    title: 'https://example.com/about',
    clicks: 5,
    impressions: 200,
    ctr: 0.025,
    position: 14.5,
    deltaClicks: 0,
  },
];

describe('filterInventoryRows', () => {
  it('returns all rows when query is blank', () => {
    expect(filterInventoryRows(SAMPLE, '   ')).toHaveLength(4);
  });

  it('filters case-insensitively across label, id, and title', () => {
    expect(filterInventoryRows(SAMPLE, 'PRIC').map((r) => r.label)).toEqual(['/pricing']);
    expect(filterInventoryRows(SAMPLE, 'example.com/d').map((r) => r.label)).toEqual(['/docs']);
  });
});

describe('sortInventoryRows', () => {
  it('sorts numeric metrics descending and pushes missing delta/position to the bottom', () => {
    expect(sortInventoryRows(SAMPLE, 'clicks', 'desc').map((r) => r.label)).toEqual([
      '/docs',
      '/pricing',
      '/blog',
      '/about',
    ]);
    expect(sortInventoryRows(SAMPLE, 'deltaClicks', 'desc').map((r) => r.label)).toEqual([
      '/pricing',
      '/about',
      '/docs',
      '/blog',
    ]);
    expect(sortInventoryRows(SAMPLE, 'deltaClicks', 'asc').map((r) => r.label)).toEqual([
      '/docs',
      '/about',
      '/pricing',
      '/blog',
    ]);
    expect(sortInventoryRows(SAMPLE, 'position', 'asc').map((r) => r.label)).toEqual([
      '/docs',
      '/pricing',
      '/about',
      '/blog',
    ]);
    expect(sortInventoryRows(SAMPLE, 'position', 'desc').map((r) => r.label)).toEqual([
      '/about',
      '/pricing',
      '/docs',
      '/blog',
    ]);
  });

  it('sorts labels alphabetically', () => {
    expect(sortInventoryRows(SAMPLE, 'label', 'asc').map((r) => r.label)).toEqual([
      '/about',
      '/blog',
      '/docs',
      '/pricing',
    ]);
  });
});

describe('nextSortState', () => {
  it('uses ascending default for label and position, descending for others', () => {
    expect(defaultSortDirection('label')).toBe('asc');
    expect(defaultSortDirection('position')).toBe('asc');
    expect(defaultSortDirection('clicks')).toBe('desc');
    expect(defaultSortDirection('ctr')).toBe('desc');

    expect(nextSortState('clicks', 'desc', 'clicks')).toEqual({
      key: 'clicks',
      direction: 'asc',
    });
    expect(nextSortState('clicks', 'desc', 'position')).toEqual({
      key: 'position',
      direction: 'asc',
    });
  });
});

describe('paginateInventoryRows', () => {
  it('clamps out-of-range pages and computes start/end indices', () => {
    const items = Array.from({ length: 23 }, (_, i) => i + 1);
    const p1 = paginateInventoryRows(items, 1, 10);
    expect(p1.pageRows).toHaveLength(10);
    expect(p1.startIndex).toBe(1);
    expect(p1.endIndex).toBe(10);
    expect(p1.totalPages).toBe(3);

    const p99 = paginateInventoryRows(items, 99, 10);
    expect(p99.page).toBe(3);
    expect(p99.pageRows).toEqual([21, 22, 23]);
    expect(p99.startIndex).toBe(21);
    expect(p99.endIndex).toBe(23);

    const empty = paginateInventoryRows([], 2, 10);
    expect(empty).toEqual({
      pageRows: [],
      page: 1,
      totalPages: 1,
      startIndex: 0,
      endIndex: 0,
    });
  });

  it('steps Prev/Next from the clamped page after inventory shrinks', () => {
    expect(stepInventoryPage(5, 2, -1)).toBe(1);
    expect(stepInventoryPage(5, 2, 1)).toBe(2);
    expect(stepInventoryPage(1, 3, -1)).toBe(1);
    expect(stepInventoryPage(2, 3, 1)).toBe(3);
  });
});
