import { describe, expect, it } from 'bun:test';

import {
  platformAccessGrantIsActive,
  platformAccessGrantPeriod,
  type PlatformAccessGrant,
} from './access-grants';

function grant(overrides: Partial<PlatformAccessGrant> = {}): PlatformAccessGrant {
  return {
    grantUid: 'pag_test',
    kind: 'internal',
    startsAt: new Date('2026-01-31T12:30:00.000Z'),
    expiresAt: new Date('2027-01-31T12:30:00.000Z'),
    ...overrides,
  };
}

describe('platform access grants', () => {
  it('uses UTC monthly periods anchored to the explicit grant start', () => {
    expect(platformAccessGrantPeriod(grant(), new Date('2026-02-15T00:00:00.000Z'))).toEqual({
      start: new Date('2026-01-31T12:30:00.000Z'),
      end: new Date('2026-02-28T12:30:00.000Z'),
    });
    expect(platformAccessGrantPeriod(grant(), new Date('2026-03-15T00:00:00.000Z'))).toEqual({
      start: new Date('2026-02-28T12:30:00.000Z'),
      end: new Date('2026-03-31T12:30:00.000Z'),
    });
  });

  it('clips the final monthly period to the grant expiry', () => {
    const expiring = grant({ expiresAt: new Date('2026-03-10T00:00:00.000Z') });

    expect(platformAccessGrantPeriod(expiring, new Date('2026-03-01T00:00:00.000Z'))).toEqual({
      start: new Date('2026-02-28T12:30:00.000Z'),
      end: new Date('2026-03-10T00:00:00.000Z'),
    });
    expect(platformAccessGrantIsActive(expiring, new Date('2026-03-10T00:00:00.000Z'))).toBe(false);
  });

  it('rejects grants that have not started or have expired', () => {
    const bounded = grant({ expiresAt: new Date('2026-02-28T12:30:00.000Z') });

    expect(platformAccessGrantPeriod(bounded, new Date('2026-01-30T00:00:00.000Z'))).toBeNull();
    expect(platformAccessGrantPeriod(bounded, new Date('2026-02-28T12:30:00.000Z'))).toBeNull();
  });
});
