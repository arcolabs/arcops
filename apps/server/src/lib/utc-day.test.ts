import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { utcDayKey } from './utc-day';

const SRC = new URL('..', import.meta.url).pathname;

function sourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      sourceFiles(full, acc);
    } else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.|\.pg\.test\./.test(entry)) {
      acc.push(full);
    }
  }
  return acc;
}

describe('utcDayKey', () => {
  it('formats the UTC calendar day, not the local one', () => {
    expect(utcDayKey(new Date('2026-01-01T00:00:00Z'))).toBe('2026-01-01');
    // 23:59:59Z is still that day in UTC even where local time is already tomorrow
    expect(utcDayKey('2025-12-31T23:59:59Z')).toBe('2025-12-31');
    expect(utcDayKey(Date.UTC(2026, 2, 9))).toBe('2026-03-09');
  });

  it('refuses an instant it cannot format instead of emitting "NaN"', () => {
    expect(() => utcDayKey('not-a-date')).toThrow();
  });
});

describe('the day-key rule has one implementation', () => {
  it('keeps toISOString().slice(0, 10) inside utc-day.ts', () => {
    const offenders = sourceFiles(SRC)
      .filter((file) => !file.endsWith('utc-day.ts'))
      .filter((file) => /toISOString\(\)\.slice\(0,\s*10\)/.test(readFileSync(file, 'utf8')));
    // A second copy is how two surfaces start bucketing the same event into
    // different days; route new callers through utcDayKey.
    expect(offenders.map((file) => file.replace(SRC, ''))).toEqual([]);
  });
});
