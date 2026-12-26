import { describe, expect, it } from 'bun:test';

import { percentChange } from './comparison';

describe('percentChange', () => {
  it('reports nothing to compare when the previous period holds no data', () => {
    // The bug this encodes: the overview route answered 100 here, so an empty
    // baseline rendered as a measured "+100.0% vs previous period".
    expect(percentChange(12, 0)).toBeNull();
    expect(percentChange(1, 0)).toBeNull();
    expect(percentChange(12, 0)).not.toBe(100);
  });

  it('keeps zero to zero flat, because that comparison does exist', () => {
    expect(percentChange(0, 0)).toBe(0);
  });

  it('computes a plain percent change when both periods hold data', () => {
    expect(percentChange(24, 12)).toBe(100);
    expect(percentChange(12, 24)).toBe(-50);
    expect(percentChange(15, 10)).toBe(50);
  });

  it('treats a non-finite side as no comparison rather than as zero', () => {
    expect(percentChange(Number.NaN, 5)).toBeNull();
    expect(percentChange(5, Number.NaN)).toBeNull();
    expect(percentChange(Number.POSITIVE_INFINITY, 5)).toBeNull();
  });
});
