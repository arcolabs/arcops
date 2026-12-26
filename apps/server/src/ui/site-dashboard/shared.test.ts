import { describe, expect, it } from 'bun:test';

import {
  changeTone,
  NO_BASELINE_LABEL,
  pointChange,
  relativeChange,
  signedPercent,
} from './shared';

describe('the line under a metric', () => {
  it('says there is nothing to compare instead of printing a percentage', () => {
    // Both of these used to render as a number: an empty baseline became a
    // measured +100%, and a non-finite change became "Flat", which claims the
    // periods matched. Neither is a statement the data supports.
    expect(signedPercent(null)).toBe(NO_BASELINE_LABEL);
    expect(signedPercent(undefined)).toBe(NO_BASELINE_LABEL);
    expect(signedPercent(Number.NaN)).toBe(NO_BASELINE_LABEL);
  });

  it('still speaks in numbers when there is a comparison', () => {
    expect(signedPercent(100)).toBe('+100.0% vs previous period');
    expect(signedPercent(-50)).toBe('-50.0% vs previous period');
    expect(signedPercent(0)).toBe('Flat vs previous period');
    expect(signedPercent(0.04)).toBe('Flat vs previous period');
  });

  it('inverts the direction for a metric where a fall is the good news', () => {
    expect(signedPercent(-25, true)).toBe('+25.0% vs previous period');
    expect(changeTone(-25, 'down')).toBe('positive');
    expect(changeTone(25, 'down')).toBe('neutral');
  });

  it('never colours a missing comparison as good news', () => {
    expect(changeTone(null)).toBe('neutral');
    expect(changeTone(undefined)).toBe('neutral');
    expect(changeTone(Number.NaN)).toBe('neutral');
    expect(changeTone(5)).toBe('positive');
    expect(changeTone(0)).toBe('neutral');
  });
});

describe('the two comparison variants agree', () => {
  it('say the same words when there is nothing to compare against', () => {
    // The Overview shipped these disagreeing: one tile read "No prior baseline"
    // beside another that claimed a measured "+100.0 pts" for the same absence,
    // because the points variant had no empty-baseline rule at all. What the
    // caller knows and the numbers cannot show — whether the previous window had
    // any sessions or impressions — now arrives as `null`.
    expect(relativeChange(12, 0).label).toBe(NO_BASELINE_LABEL);
    expect(relativeChange(12, 0).tone).toBe('neutral');
    expect(pointChange(100, null).label).toBe(NO_BASELINE_LABEL);
    expect(pointChange(100, null).tone).toBe('neutral');
    expect(signedPercent(null)).toBe(NO_BASELINE_LABEL);
  });

  it('keeps them different on a real zero, because the arithmetic differs', () => {
    // A percent change from zero does not exist, however real the zero was, so
    // the count variants refuse it. A point change from zero is ordinary
    // arithmetic, and hiding it would under-claim a genuine rise in a rate.
    expect(relativeChange(12, 0).label).toBe(NO_BASELINE_LABEL);
    expect(pointChange(40, 0).label).toBe('+40.0 pts vs prior');
    expect(pointChange(0, 0).label).toBe('No change');
    expect(relativeChange(0, 0).label).toBe('No change');
  });

  it('still speaks in numbers when both periods hold data', () => {
    expect(relativeChange(24, 12).label).toBe('+100.0% vs prior');
    expect(relativeChange(12, 24).label).toBe('-50.0% vs prior');
    expect(pointChange(12, 24).label).toBe('-12.0 pts vs prior');
  });

  it('treats an explicitly unknown baseline the same as an absent one', () => {
    expect(pointChange(0, null).label).toBe('No change');
    expect(relativeChange(30, null).label).toBe(NO_BASELINE_LABEL);
    expect(pointChange(30, Number.NaN).label).toBe(NO_BASELINE_LABEL);
  });

  it('inverts direction where a fall is the improvement', () => {
    expect(relativeChange(50, 100, true).tone).toBe('positive');
    expect(pointChange(20, 30, true).tone).toBe('positive');
  });
});
