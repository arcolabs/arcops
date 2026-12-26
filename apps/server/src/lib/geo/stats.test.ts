import { describe, expect, test } from 'bun:test';
import { computeGapPriorityScore, hasNonOverlappingDrop, wilsonInterval95 } from './stats';

describe('geo/stats', () => {
  test('computes bounded 95% Wilson intervals', () => {
    expect(wilsonInterval95(0, 0)).toEqual({
      successes: 0,
      total: 0,
      rate: 0,
      lower: 0,
      upper: 0,
    });
    const half = wilsonInterval95(10, 20);
    expect(half.rate).toBe(0.5);
    expect(half.lower).toBeGreaterThan(0.28);
    expect(half.lower).toBeLessThan(0.32);
    expect(half.upper).toBeGreaterThan(0.68);
    expect(half.upper).toBeLessThan(0.72);

    const zero = wilsonInterval95(0, 20);
    expect(zero.lower).toBe(0);
    expect(zero.upper).toBeGreaterThan(0.1);
  });

  test('noise-gates drops requiring min runs and non-overlapping CIs', () => {
    const highPrev = wilsonInterval95(18, 20);
    const lowCurr = wilsonInterval95(4, 20);
    expect(hasNonOverlappingDrop(lowCurr, highPrev)).toBe(true);

    const smallLow = wilsonInterval95(1, 5);
    expect(hasNonOverlappingDrop(smallLow, highPrev)).toBe(false);

    const noisyCurr = wilsonInterval95(14, 20);
    expect(hasNonOverlappingDrop(noisyCurr, highPrev)).toBe(false);
  });

  test('down-weights already-live placements in gap priority score', () => {
    const open = computeGapPriorityScore({
      citations30d: 4,
      enginesCount: 2,
      bofuWeight: 2,
      competitorCoMentionRate: 0.5,
      dsAuthority: 3,
      alreadyLivePlacement: false,
    });
    const live = computeGapPriorityScore({
      citations30d: 4,
      enginesCount: 2,
      bofuWeight: 2,
      competitorCoMentionRate: 0.5,
      dsAuthority: 3,
      alreadyLivePlacement: true,
    });
    expect(open).toBeGreaterThan(0);
    expect(Math.round(live * 5 * 10) / 10).toBeCloseTo(open, 0);
  });
});
