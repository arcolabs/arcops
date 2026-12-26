import { afterEach, describe, expect, test } from 'bun:test';

import { credentialWritesFrozen } from './credential-write-fence';

const previous = process.env.CREDENTIAL_WRITES_FROZEN;

afterEach(() => {
  if (previous === undefined) delete process.env.CREDENTIAL_WRITES_FROZEN;
  else process.env.CREDENTIAL_WRITES_FROZEN = previous;
});

describe('credential write fence', () => {
  test('is method-independent for OAuth GET callbacks', () => {
    process.env.CREDENTIAL_WRITES_FROZEN = '1';
    expect(credentialWritesFrozen()).toBe(true);
  });

  test('is open when the operator fence is disabled', () => {
    delete process.env.CREDENTIAL_WRITES_FROZEN;
    expect(credentialWritesFrozen()).toBe(false);
  });
});
