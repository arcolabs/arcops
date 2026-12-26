import { describe, expect, test } from 'bun:test';

import {
  apiKeyCreatorLabel,
  canRevokeApiKey,
  formatApiKeySitesLabel,
  formatBlockedRuntimeExplanation,
  formatEligibleRuntimeOptionLabel,
  needsSharedCredentialConfirmation,
  normalizeApiKeySiteIds,
  runtimeDispatchPolicyMeta,
  runtimeOwnerLabel,
} from './runtime-permissions-state';

describe('runtime-permissions-state', () => {
  test('formats runtime owner and policy badges', () => {
    expect(runtimeOwnerLabel({ ownerUserId: null, ownerName: null, ownerEmail: null })).toBe(
      'Unowned (legacy)',
    );
    expect(
      runtimeOwnerLabel({ ownerUserId: 'u1', ownerName: 'Kai', ownerEmail: 'kai@exampleorg.dev' }),
    ).toBe('Kai');
    expect(
      runtimeOwnerLabel({ ownerUserId: 'u1', ownerName: null, ownerEmail: 'kai@exampleorg.dev' }),
    ).toBe('kai@exampleorg.dev');

    expect(runtimeDispatchPolicyMeta('private').badgeVariant).toBe('neutral');
    expect(runtimeDispatchPolicyMeta('specific_members', 2)).toEqual({
      label: 'Selected teammates (2)',
      shortLabel: 'Shared (2)',
      badgeVariant: 'info',
    });
    expect(runtimeDispatchPolicyMeta('workspace').badgeVariant).toBe('warning');
  });

  test('normalizes and formats multi-product API key site scope', () => {
    const sites = [
      { id: 1, name: 'ExampleApp' },
      { id: 2, name: 'ExampleCo' },
      { id: 3, name: 'CronPulse' },
    ];
    expect(normalizeApiKeySiteIds({ siteId: null, siteIds: [] })).toEqual([]);
    expect(normalizeApiKeySiteIds({ siteId: 2, siteIds: undefined })).toEqual([2]);
    expect(normalizeApiKeySiteIds({ siteId: 1, siteIds: [3, 1, 3] })).toEqual([1, 3]);

    expect(formatApiKeySitesLabel({ siteId: null, siteIds: [] }, sites)).toBe('All products');
    expect(formatApiKeySitesLabel({ siteId: 2 }, sites)).toBe('ExampleCo');
    expect(formatApiKeySitesLabel({ siteId: null, siteIds: [1, 2] }, sites)).toBe(
      'ExampleApp, ExampleCo',
    );
    expect(formatApiKeySitesLabel({ siteId: null, siteIds: [1, 2, 3] }, sites)).toBe(
      'ExampleApp, ExampleCo +1 more',
    );
  });

  test('enforces creator-or-admin API key revocation and creator labels', () => {
    expect(canRevokeApiKey({ enabled: false, createdByUserId: 'u1' }, 'owner', 'u1')).toBe(false);
    expect(canRevokeApiKey({ enabled: true, createdByUserId: 'u2' }, 'admin', 'u1')).toBe(true);
    expect(canRevokeApiKey({ enabled: true, createdByUserId: 'u1' }, 'member', 'u1')).toBe(true);
    expect(canRevokeApiKey({ enabled: true, createdByUserId: 'u2' }, 'member', 'u1')).toBe(false);
    expect(canRevokeApiKey({ enabled: true, createdByUserId: null }, 'member', 'u1')).toBe(false);

    const members = [
      { userId: 'u2', name: 'Alice', email: 'alice@exampleorg.dev', role: 'member' },
    ];
    expect(apiKeyCreatorLabel({ createdByUserId: 'u1' }, 'u1', members)).toBe('You');
    expect(apiKeyCreatorLabel({ createdByUserId: 'u2' }, 'u1', members)).toBe('Alice');
    expect(apiKeyCreatorLabel({ createdByUserId: null }, 'u1', members)).toBe('Legacy / shared');
  });

  test('detects when shared-credential confirmation modal is required', () => {
    expect(
      needsSharedCredentialConfirmation({
        currentPolicy: 'private',
        nextPolicy: 'workspace',
      }),
    ).toBe(true);
    expect(
      needsSharedCredentialConfirmation({
        currentPolicy: 'private',
        nextPolicy: 'specific_members',
        nextAllowedUserIds: ['u2'],
      }),
    ).toBe(true);
    expect(
      needsSharedCredentialConfirmation({
        currentPolicy: 'workspace',
        nextPolicy: 'private',
      }),
    ).toBe(false);
    expect(
      needsSharedCredentialConfirmation({
        currentPolicy: 'specific_members',
        nextPolicy: 'specific_members',
        currentAllowedUserIds: ['u2', 'u3'],
        nextAllowedUserIds: ['u2'],
      }),
    ).toBe(false);
    expect(
      needsSharedCredentialConfirmation({
        currentPolicy: 'specific_members',
        nextPolicy: 'specific_members',
        currentAllowedUserIds: ['u2'],
        nextAllowedUserIds: ['u2', 'u3'],
      }),
    ).toBe(true);
  });

  test('formats blocked and eligible runtime drawer labels', () => {
    expect(
      formatBlockedRuntimeExplanation({
        id: 10,
        runtime_uid: 'rt_10',
        machine_name: 'maco',
        owner_user_id: 'u2',
        owner_name: 'Bob',
        owner_email: 'bob@exampleorg.dev',
        dispatch_policy: 'private',
        denied_code: 'runtime_private',
        denied_reason: 'Private',
      }),
    ).toContain('Private to Bob');

    const unownedExplanation = formatBlockedRuntimeExplanation({
      id: 11,
      runtime_uid: 'rt_11',
      machine_name: 'legacy-box',
      owner_user_id: null,
      owner_name: null,
      owner_email: null,
      dispatch_policy: 'private',
      denied_code: 'runtime_owner_required',
      denied_reason: 'No owner',
    });
    expect(unownedExplanation).toContain('Unowned legacy runtime');
    expect(unownedExplanation).toContain('--runtime-uid');

    expect(
      formatEligibleRuntimeOptionLabel({
        machine_name: 'maco',
        driver: 'claude',
        owner_name: 'Kai',
        owner_email: null,
        dispatch_policy: 'private',
      }),
    ).toBe('maco · claude (Kai · Private)');
  });
});
