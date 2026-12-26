import { afterEach, describe, expect, it } from 'bun:test';

import { discoverExternalAccount } from './connections';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('email connection health metadata', () => {
  it('captures Resend quota and rate-limit headers without inventing plan limits', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: {
          'x-resend-daily-quota': '17',
          'x-resend-monthly-quota': '412',
          'ratelimit-limit': '10',
          'ratelimit-remaining': '9',
          'ratelimit-reset': '1',
        },
      })) as unknown as typeof fetch;

    expect(await discoverExternalAccount('resend', 'oauth-token')).toEqual({
      label: 'Resend account',
      quota: {
        source: 'provider_headers',
        dailyUsed: '17',
        monthlyUsed: '412',
      },
      rateLimit: { limit: 10, remaining: 9, resetSeconds: 1 },
    });
  });

  it('fails closed when a Resend health response is not a resource list', async () => {
    globalThis.fetch = (async () => new Response('{', { status: 200 })) as unknown as typeof fetch;
    await expect(discoverExternalAccount('resend', 'oauth-token')).rejects.toMatchObject({
      code: 'provider_health_failed',
    });
  });

  it('does not invent zero rate limits when Resend omits the headers', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ data: [] }), {
        status: 200,
      })) as unknown as typeof fetch;
    expect(await discoverExternalAccount('resend', 'oauth-token')).toEqual({
      label: 'Resend account',
    });
  });

  it('retains only safe Cloudflare account labels and rate-limit headers', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          success: true,
          errors: [],
          result: [
            {
              status: 'accepted',
              account: { id: 'account-1', name: 'Internal' },
            },
          ],
        }),
        {
          status: 200,
          headers: {
            ratelimit: '"default";r=1199;t=300',
            'ratelimit-policy': '"default";q=1200;w=300',
          },
        },
      )) as unknown as typeof fetch;

    expect(await discoverExternalAccount('cloudflare_email', 'oauth-token')).toEqual({
      label: 'Internal',
      accounts: [{ id: 'account-1', name: 'Internal' }],
      rateLimit: {
        state: '"default";r=1199;t=300',
        policy: '"default";q=1200;w=300',
      },
    });
  });
});
