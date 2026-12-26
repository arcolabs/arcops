import { describe, expect, test } from 'bun:test';

import { replacementConfirmationMatches } from './replacement-confirmation';

describe('Cloudflare route replacement confirmation', () => {
  test('only authorizes the exact reviewed plan hash', () => {
    expect(replacementConfirmationMatches('plan-a', 'plan-a')).toBe(true);
    expect(replacementConfirmationMatches('plan-b', 'plan-a')).toBe(false);
    expect(replacementConfirmationMatches(null, 'plan-a')).toBe(false);
    expect(replacementConfirmationMatches('plan-a', null)).toBe(false);
  });
});
