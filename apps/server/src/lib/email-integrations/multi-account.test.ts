import { describe, expect, it } from 'bun:test';

import { deriveEmailProviderAccountKey, presentEmailConnection } from './connections';

describe('multi-account email connections (unit)', () => {
  it('derives deterministic sorted unique account key for Cloudflare', () => {
    expect(
      deriveEmailProviderAccountKey('cloudflare_email', {
        label: 'Cloudflare accounts',
        accounts: [
          { id: 'acct-b', name: 'B' },
          { id: 'acct-a', name: 'A' },
          { id: 'acct-a', name: 'A dup' },
        ],
      }),
    ).toBe('acct-a,acct-b');

    expect(
      deriveEmailProviderAccountKey(
        'cloudflare_email',
        { label: 'Cloudflare' },
        { accountId: 'acct-fallback' },
      ),
    ).toBe('acct-fallback');

    expect(deriveEmailProviderAccountKey('cloudflare_email', { label: 'Empty' })).toBeNull();
  });

  it('derives stable key fingerprints for Resend OAuth vs API tokens', () => {
    const oauthKey1 = deriveEmailProviderAccountKey(
      'resend',
      { label: 'Resend account' },
      { accessToken: 'acc_1', refreshToken: 'ref_same' },
    );
    const oauthKey2 = deriveEmailProviderAccountKey(
      'resend',
      { label: 'Resend account' },
      { accessToken: 'acc_2', refreshToken: 'ref_same' },
    );
    const oauthKeyDifferent = deriveEmailProviderAccountKey(
      'resend',
      { label: 'Resend account' },
      { accessToken: 'acc_1', refreshToken: 'ref_other' },
    );
    const apiKey1 = deriveEmailProviderAccountKey(
      'resend',
      { label: 'Legacy Resend account' },
      { accessToken: 're_live_123' },
    );

    expect(oauthKey1).toMatch(/^oauth:[a-f0-9]{32}$/);
    expect(oauthKey1).toBe(oauthKey2);
    expect(oauthKey1).not.toBe(oauthKeyDifferent);
    expect(apiKey1).toMatch(/^key:[a-f0-9]{32}$/);
  });

  it('presents provider_account_key, account_label, accounts, and bound_site_count', () => {
    const now = new Date('2026-12-10T00:00:00.000Z');
    const presented = presentEmailConnection(
      {
        id: 7,
        connectionUid: 'epc_multi_1',
        orgId: 'org_1',
        provider: 'cloudflare_email',
        providerAccountKey: 'acct-1,acct-2',
        authMode: 'oauth',
        encryptedCredentials: 'enc',
        ciphertextKeyId: 'k1',
        scopesJson: ['memberships.read'],
        tokenExpiresAt: null,
        externalAccountJson: {
          label: 'Cloudflare accounts',
          accounts: [
            { id: 'acct-1', name: 'Personal' },
            { id: 'acct-2', name: 'Work' },
          ],
        },
        authorizationVersion: 1,
        credentialVersion: 1,
        status: 'active',
        lastHealthCheckAt: now,
        lastHealthStatus: 'ok',
        lastHealthError: null,
        createdByUserId: 'u1',
        disconnectedAt: null,
        createdAt: now,
        updatedAt: now,
      },
      { send: 2, receive: 1 },
      2,
    );

    expect(presented).toMatchObject({
      connection_uid: 'epc_multi_1',
      provider: 'cloudflare_email',
      provider_account_key: 'acct-1,acct-2',
      account_label: 'Cloudflare accounts',
      accounts: [
        { id: 'acct-1', name: 'Personal' },
        { id: 'acct-2', name: 'Work' },
      ],
      bound_site_count: 2,
      channels: { send: 2, receive: 1 },
      status: 'active',
    });
  });
});
