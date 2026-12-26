import { afterEach, describe, expect, test } from 'bun:test';

import {
  emailChannelFingerprint,
  validateEmailReauthorizationCandidate,
  validateEmailReauthorizationScopes,
  type BoundChannel,
} from './reauthorization';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function channel(overrides: Partial<BoundChannel> = {}): BoundChannel {
  return {
    id: 1,
    channelUid: 'esc_active',
    bindingVersion: 3,
    status: 'active',
    domain: 'example.com',
    providerResourceJson: null,
    ...overrides,
  };
}

describe('email OAuth replacement compatibility', () => {
  test('requires the candidate grant to preserve every saved scope', () => {
    expect(() =>
      validateEmailReauthorizationScopes(
        ['memberships.read', 'email-routing-rule.write'],
        ['memberships.read'],
      ),
    ).toThrow(expect.objectContaining({ code: 'grant_binding_mismatch', httpStatus: 409 }));
    expect(() =>
      validateEmailReauthorizationScopes(
        ['memberships.read'],
        ['email-routing-rule.write', 'memberships.read'],
      ),
    ).not.toThrow();
  });

  test('fingerprints bindings independently of query order', () => {
    const first = channel();
    const second = channel({ id: 2, channelUid: 'esc_second', bindingVersion: 1 });
    expect(emailChannelFingerprint([first, second])).toBe(emailChannelFingerprint([second, first]));
    expect(emailChannelFingerprint([first])).not.toBe(
      emailChannelFingerprint([{ ...first, bindingVersion: first.bindingVersion + 1 }]),
    );
  });

  test('rejects a Cloudflare grant that omits a bound account', async () => {
    await expect(
      validateEmailReauthorizationCandidate({
        provider: 'cloudflare_email',
        accessToken: 'candidate-token',
        externalAccount: { accounts: [{ id: 'different-account', name: 'Different' }] },
        channels: [
          channel({
            providerResourceJson: { accountId: 'bound-account', zoneId: 'zone-1' },
          }),
        ],
      }),
    ).rejects.toMatchObject({ code: 'grant_binding_mismatch' });
  });

  test('accepts a Cloudflare grant that can still access every bound zone', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          success: true,
          result: [
            {
              id: 'zone-1',
              name: 'example.com',
              account: { id: 'bound-account', name: 'Bound' },
            },
          ],
          result_info: { page: 1, total_pages: 1 },
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

    await expect(
      validateEmailReauthorizationCandidate({
        provider: 'cloudflare_email',
        accessToken: 'candidate-token',
        externalAccount: { accounts: [{ id: 'bound-account', name: 'Bound' }] },
        channels: [
          channel({
            providerResourceJson: { accountId: 'bound-account', zoneId: 'zone-1' },
          }),
        ],
      }),
    ).resolves.toBeUndefined();
  });

  test('rejects a Resend grant that cannot access a bound domain', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          data: [],
          has_more: false,
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

    await expect(
      validateEmailReauthorizationCandidate({
        provider: 'resend',
        accessToken: 'candidate-token',
        externalAccount: { label: 'Resend account' },
        channels: [channel()],
      }),
    ).rejects.toMatchObject({ code: 'grant_binding_mismatch' });
  });
});
