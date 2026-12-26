import { describe, expect, it } from 'bun:test';

import { legacyTokenSunsetPolicy } from './legacy-token-policy';

describe('legacy token sunset policy', () => {
  const now = new Date('2026-08-02T00:00:00.000Z');

  it('keeps the compatibility path open only when unset or before the date', () => {
    expect(legacyTokenSunsetPolicy(now, undefined).accepted).toBe(true);
    expect(legacyTokenSunsetPolicy(now, '2026-08-03T00:00:00Z').accepted).toBe(true);
    expect(legacyTokenSunsetPolicy(now, '2026-08-01T23:59:59Z').accepted).toBe(false);
  });

  it('fails closed for malformed configuration', () => {
    expect(legacyTokenSunsetPolicy(now, 'tomorrow-ish')).toEqual({
      configured: true,
      invalid: true,
      sunsetAt: null,
      accepted: false,
    });
  });
});
