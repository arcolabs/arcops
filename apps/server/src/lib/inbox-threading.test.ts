import { describe, expect, test } from 'bun:test';

import { threadHasExternalParticipant } from './inbox-threading';

describe('inbox thread fallback matching', () => {
  test('matches the same external sender case-insensitively', () => {
    expect(
      threadHasExternalParticipant(
        ['support@example.com', 'Customer@External.test'],
        'customer@external.test',
      ),
    ).toBe(true);
  });

  test('does not treat the shared support address as customer overlap', () => {
    expect(
      threadHasExternalParticipant(
        ['support@example.com', 'first@external.test'],
        'second@external.test',
      ),
    ).toBe(false);
  });
});
