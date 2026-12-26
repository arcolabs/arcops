import { describe, expect, test } from 'bun:test';

import { presentCurrentProductLanguage } from './product-language';

describe('current Product language presentation', () => {
  test('maps known generated legacy terms without changing unrelated text', () => {
    expect(
      presentCurrentProductLanguage('I formed Work Card gwc_123 in this Employee Thread.'),
    ).toBe('I formed Work gwc_123 in this Conversation.');
    expect(presentCurrentProductLanguage('This thread-safe worker updates Work.')).toBe(
      'This thread-safe worker updates Work.',
    );
    expect(presentCurrentProductLanguage(null)).toBeNull();
  });
});
