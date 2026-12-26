import { describe, expect, test } from 'bun:test';

import { INTEGRATION_GRANT_STATUSES, type IntegrationGrantStatus } from './contracts';
import { oauthGrantPurposeForStatus, type OAuthGrantPurpose } from './grant-lifecycle';

const expectedPurpose = new Map<
  IntegrationGrantStatus | null | undefined,
  OAuthGrantPurpose | null
>([
  [undefined, 'connect'],
  [null, 'connect'],
  ['not_connected', 'connect'],
  ['disconnected', 'connect'],
  ['reconnect_required', 'reauthorize'],
  ['pending_oauth', null],
  ['active', null],
  ['error', null],
  ['disconnecting', null],
  ['revocation_failed', null],
]);

describe('integration grant lifecycle', () => {
  test('assigns one OAuth purpose to every grant state', () => {
    expect(new Set(expectedPurpose.keys())).toEqual(
      new Set([undefined, null, ...INTEGRATION_GRANT_STATUSES]),
    );

    for (const [status, purpose] of expectedPurpose) {
      expect(oauthGrantPurposeForStatus(status)).toBe(purpose);
    }
  });
});
