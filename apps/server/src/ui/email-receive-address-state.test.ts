import { describe, expect, test } from 'bun:test';

import {
  hasPendingReceiveAddressChanges,
  receiveAddressPresentation,
} from './email-receive-address-state';

describe('receiving address UI state', () => {
  test('describes a saved draft as a pending change, not a setup failure', () => {
    expect(receiveAddressPresentation({ status: 'draft', desired_enabled: true })).toEqual({
      variant: 'warning',
      label: 'Pending changes',
      detail: 'Saved; starts receiving after Review and Apply',
    });
  });

  test('explains pending enable and disable intent without changing effective state', () => {
    expect(receiveAddressPresentation({ status: 'active', desired_enabled: false }).detail).toBe(
      'Will stop receiving after Apply',
    );
    expect(receiveAddressPresentation({ status: 'disabled', desired_enabled: true }).detail).toBe(
      'Will start receiving after Apply',
    );
  });

  test('only reports unapplied desired-state changes', () => {
    expect(
      hasPendingReceiveAddressChanges([
        { status: 'active', desired_enabled: true },
        { status: 'disabled', desired_enabled: false },
      ]),
    ).toBe(false);
    expect(
      hasPendingReceiveAddressChanges([
        { status: 'active', desired_enabled: true },
        { status: 'draft', desired_enabled: true },
      ]),
    ).toBe(true);
  });
});
