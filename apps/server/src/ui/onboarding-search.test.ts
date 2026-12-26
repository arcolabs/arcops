import { describe, expect, test } from 'bun:test';

import { parseRestartFlag } from './onboarding-search';

describe('onboarding restart search flag', () => {
  test('accepts the parsed and raw spellings of a restart request', () => {
    // `?restart=1` reaches validateSearch as the number 1 after TanStack's
    // JSON parse; the string form only survives a non-JSON value.
    expect(parseRestartFlag(1)).toBe(true);
    expect(parseRestartFlag(true)).toBe(true);
    expect(parseRestartFlag('1')).toBe(true);
    expect(parseRestartFlag('true')).toBe(true);
  });

  test('treats anything else as no restart', () => {
    for (const value of [undefined, null, 0, 2, false, '', '0', 'false', 'yes']) {
      expect(parseRestartFlag(value)).toBeUndefined();
    }
  });
});
