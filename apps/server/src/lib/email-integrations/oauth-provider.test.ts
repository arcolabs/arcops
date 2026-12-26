import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import {
  buildEmailOAuthAuthorizeUrl,
  exchangeEmailOAuthCode,
  refreshEmailOAuthToken,
  revokeEmailOAuthToken,
} from './oauth-provider';

const originalFetch = globalThis.fetch;
const originalEnv = {
  RESEND_OAUTH_CLIENT_ID: process.env.RESEND_OAUTH_CLIENT_ID,
  RESEND_OAUTH_CLIENT_SECRET: process.env.RESEND_OAUTH_CLIENT_SECRET,
  CLOUDFLARE_EMAIL_OAUTH_CLIENT_ID: process.env.CLOUDFLARE_EMAIL_OAUTH_CLIENT_ID,
  CLOUDFLARE_EMAIL_OAUTH_CLIENT_SECRET: process.env.CLOUDFLARE_EMAIL_OAUTH_CLIENT_SECRET,
  CLOUDFLARE_EMAIL_OAUTH_SCOPES: process.env.CLOUDFLARE_EMAIL_OAUTH_SCOPES,
  CLOUDFLARE_EMAIL_OAUTH_RELAY_URL: process.env.CLOUDFLARE_EMAIL_OAUTH_RELAY_URL,
  CLOUDFLARE_EMAIL_OAUTH_RELAY_SECRET: process.env.CLOUDFLARE_EMAIL_OAUTH_RELAY_SECRET,
};

beforeEach(() => {
  process.env.RESEND_OAUTH_CLIENT_ID = 'resend:id';
  process.env.RESEND_OAUTH_CLIENT_SECRET = 'resend secret';
  process.env.CLOUDFLARE_EMAIL_OAUTH_CLIENT_ID = 'cf-client';
  process.env.CLOUDFLARE_EMAIL_OAUTH_CLIENT_SECRET = 'cf-secret';
  process.env.CLOUDFLARE_EMAIL_OAUTH_SCOPES =
    'offline_access memberships.read email-routing-rule.write workers-scripts.write email-sending.write';
  delete process.env.CLOUDFLARE_EMAIL_OAUTH_RELAY_URL;
  delete process.env.CLOUDFLARE_EMAIL_OAUTH_RELAY_SECRET;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value == null) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('Email OAuth provider wire contract', () => {
  it('builds a Resend confidential-client authorization URL with PKCE', () => {
    const url = new URL(
      buildEmailOAuthAuthorizeUrl({
        provider: 'resend',
        state: 'state-1',
        redirectUri: 'https://arcops.cc/api/email/oauth/resend/callback',
        codeChallenge: 'challenge-1',
      }),
    );
    expect(url.origin + url.pathname).toBe('https://api.resend.com/oauth/authorize');
    expect(url.searchParams.get('client_id')).toBe('resend:id');
    expect(url.searchParams.get('scope')).toBe('full_access');
    expect(url.searchParams.get('state')).toBe('state-1');
    expect(url.searchParams.get('code_challenge')).toBe('challenge-1');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('exchanges a Resend code with Basic client auth plus PKCE', async () => {
    let captured: { url: string; init?: RequestInit } | null = null;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      captured = { url: String(url), init };
      return new Response(
        JSON.stringify({
          access_token: 'access-1',
          refresh_token: 'refresh-1',
          token_type: 'Bearer',
          expires_in: 900,
          scope: 'full_access',
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const bundle = await exchangeEmailOAuthCode({
      provider: 'resend',
      code: 'code-1',
      redirectUri: 'https://arcops.cc/api/email/oauth/resend/callback',
      codeVerifier: 'verifier-1',
    });
    const exchangeCall = captured as { url: string; init?: RequestInit } | null;
    expect(exchangeCall?.url).toBe('https://api.resend.com/oauth/token');
    const headers = exchangeCall?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(
      `Basic ${Buffer.from('resend%3Aid:resend+secret').toString('base64')}`,
    );
    const body = new URLSearchParams(String(exchangeCall?.init?.body));
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code_verifier')).toBe('verifier-1');
    expect(body.has('client_id')).toBe(false);
    expect(body.has('client_secret')).toBe(false);
    expect(bundle.refreshToken).toBe('refresh-1');
    expect(bundle.scope).toEqual(['full_access']);
  });

  it('uses the rotating Resend refresh grant and revokes with client auth', async () => {
    const calls: Array<{ url: string; body: string }> = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body ?? '') });
      if (String(url).endsWith('/revoke')) return new Response('{}', { status: 200 });
      return new Response(
        JSON.stringify({
          access_token: 'access-2',
          refresh_token: 'refresh-2',
          expires_in: 900,
          scope: 'full_access',
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const refreshed = await refreshEmailOAuthToken('resend', 'refresh-1', ['full_access']);
    await revokeEmailOAuthToken('resend', refreshed.refreshToken!);
    expect(new URLSearchParams(calls[0].body).get('refresh_token')).toBe('refresh-1');
    expect(new URLSearchParams(calls[0].body).has('client_id')).toBe(false);
    expect(refreshed.refreshToken).toBe('refresh-2');
    expect(new URLSearchParams(calls[1].body).get('token')).toBe('refresh-2');
    expect(new URLSearchParams(calls[1].body).has('client_id')).toBe(false);
  });

  it('retains the registered scope when a refresh response omits scope', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          access_token: 'access-2',
          refresh_token: 'refresh-2',
          expires_in: 900,
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    const refreshed = await refreshEmailOAuthToken('resend', 'refresh-1', ['full_access']);
    expect(refreshed.scope).toEqual(['full_access']);
  });

  it('validates refresh responses against the scopes granted to the connection', async () => {
    process.env.CLOUDFLARE_EMAIL_OAUTH_SCOPES = [
      'offline_access',
      'memberships.read',
      'email-routing-rule.write',
      'workers-scripts.write',
      'email-sending.write',
    ].join(' ');
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          access_token: 'cf-access-2',
          refresh_token: 'cf-refresh-2',
          token_type: 'Bearer',
          expires_in: 900,
          scope: 'offline_access memberships.read email-sending.write',
        }),
        { status: 200 },
      )) as unknown as typeof fetch;

    const refreshed = await refreshEmailOAuthToken('cloudflare_email', 'cf-refresh-1', [
      'offline_access',
      'memberships.read',
      'email-sending.write',
    ]);

    expect(refreshed.scope).toEqual(['offline_access', 'memberships.read', 'email-sending.write']);
  });

  it('uses the configured Cloudflare authorization endpoint and exact scope set', () => {
    const url = new URL(
      buildEmailOAuthAuthorizeUrl({
        provider: 'cloudflare_email',
        state: 'state-cf',
        redirectUri: 'https://arcops.cc/api/email/oauth/cloudflare_email/callback',
        codeChallenge: 'challenge-cf',
      }),
    );
    expect(url.origin + url.pathname).toBe('https://dash.cloudflare.com/oauth2/auth');
    expect(url.searchParams.get('scope')).toBe(
      'offline_access memberships.read email-routing-rule.write workers-scripts.write email-sending.write',
    );
  });

  it('fails closed on a malformed Cloudflare scope set', () => {
    process.env.CLOUDFLARE_EMAIL_OAUTH_SCOPES = 'workers-scripts.write workers-scripts.write';
    expect(() =>
      buildEmailOAuthAuthorizeUrl({
        provider: 'cloudflare_email',
        state: 'state-cf',
        redirectUri: 'https://arcops.cc/api/email/oauth/cloudflare_email/callback',
        codeChallenge: 'challenge-cf',
      }),
    ).toThrow('contains an invalid OAuth scope set');
  });

  it('uses client_secret_basic for the Cloudflare token endpoint', async () => {
    let captured: RequestInit | undefined;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      captured = init;
      return new Response(
        JSON.stringify({
          access_token: 'cf-access',
          refresh_token: 'cf-refresh',
          token_type: 'Bearer',
          expires_in: 900,
          scope:
            'offline_access memberships.read email-routing-rule.write workers-scripts.write email-sending.write',
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    await exchangeEmailOAuthCode({
      provider: 'cloudflare_email',
      code: 'cf-code',
      redirectUri: 'https://arcops.cc/api/email/oauth/cloudflare_email/callback',
      codeVerifier: 'cf-verifier',
    });
    const headers = captured?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(
      `Basic ${Buffer.from('cf-client:cf-secret').toString('base64')}`,
    );
    expect(new URLSearchParams(String(captured?.body)).has('client_id')).toBe(false);
  });

  it('routes Cloudflare token and revoke requests through the configured relay', async () => {
    process.env.CLOUDFLARE_EMAIL_OAUTH_RELAY_URL = 'https://relay.example';
    process.env.CLOUDFLARE_EMAIL_OAUTH_RELAY_SECRET = 'relay-secret';
    const calls: Array<{ url: string; authorization: string }> = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        authorization: (init?.headers as Record<string, string>).Authorization,
      });
      if (String(url).endsWith('/revoke')) return new Response('{}', { status: 200 });
      return new Response(
        JSON.stringify({
          access_token: 'cf-access',
          refresh_token: 'cf-refresh',
          token_type: 'Bearer',
          expires_in: 900,
          scope:
            'offline_access memberships.read email-routing-rule.write workers-scripts.write email-sending.write',
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    await exchangeEmailOAuthCode({
      provider: 'cloudflare_email',
      code: 'cf-code',
      redirectUri: 'https://arcops.cc/api/email/oauth/cloudflare_email/callback',
      codeVerifier: 'cf-verifier',
    });
    await revokeEmailOAuthToken('cloudflare_email', 'cf-refresh');

    expect(calls).toEqual([
      { url: 'https://relay.example/oauth/token', authorization: 'Bearer relay-secret' },
      { url: 'https://relay.example/oauth/revoke', authorization: 'Bearer relay-secret' },
    ]);
  });

  it('fails closed when the Cloudflare relay configuration is partial or unsafe', async () => {
    process.env.CLOUDFLARE_EMAIL_OAUTH_RELAY_URL = 'https://relay.example';
    await expect(
      exchangeEmailOAuthCode({
        provider: 'cloudflare_email',
        code: 'cf-code',
        redirectUri: 'https://arcops.cc/api/email/oauth/cloudflare_email/callback',
        codeVerifier: 'cf-verifier',
      }),
    ).rejects.toMatchObject({ code: 'oauth_relay_configuration_invalid' });

    process.env.CLOUDFLARE_EMAIL_OAUTH_RELAY_SECRET = 'relay-secret';
    process.env.CLOUDFLARE_EMAIL_OAUTH_RELAY_URL = 'http://relay.example/path';
    await expect(revokeEmailOAuthToken('cloudflare_email', 'cf-refresh')).rejects.toMatchObject({
      code: 'oauth_relay_configuration_invalid',
    });
  });

  it('rejects a partial grant instead of saving a falsely active connection', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          access_token: 'cf-access',
          refresh_token: 'cf-refresh',
          token_type: 'Bearer',
          expires_in: 900,
          scope: 'offline_access memberships.read email-routing-rule.write workers-scripts.write',
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await expect(
      exchangeEmailOAuthCode({
        provider: 'cloudflare_email',
        code: 'cf-code',
        redirectUri: 'https://arcops.cc/api/email/oauth/cloudflare_email/callback',
        codeVerifier: 'cf-verifier',
      }),
    ).rejects.toMatchObject({ code: 'oauth_token_invalid' });
  });

  it('rejects an expiring authorization grant without a refresh token', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          access_token: 'access-only',
          token_type: 'Bearer',
          expires_in: 900,
          scope: 'full_access',
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await expect(
      exchangeEmailOAuthCode({
        provider: 'resend',
        code: 'code-1',
        redirectUri: 'https://arcops.cc/api/email/oauth/resend/callback',
        codeVerifier: 'verifier-1',
      }),
    ).rejects.toMatchObject({ code: 'oauth_token_invalid' });
  });

  it('rejects a malformed token lifetime instead of treating it as non-expiring', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          access_token: 'access-1',
          refresh_token: 'refresh-1',
          token_type: 'Bearer',
          expires_in: '900',
          scope: 'full_access',
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await expect(
      exchangeEmailOAuthCode({
        provider: 'resend',
        code: 'code-1',
        redirectUri: 'https://arcops.cc/api/email/oauth/resend/callback',
        codeVerifier: 'verifier-1',
      }),
    ).rejects.toMatchObject({ code: 'oauth_token_invalid' });
  });

  it('does not treat a revoke authentication error as success', async () => {
    globalThis.fetch = (async () => new Response('{}', { status: 401 })) as unknown as typeof fetch;
    await expect(revokeEmailOAuthToken('resend', 'refresh-token')).rejects.toMatchObject({
      code: 'oauth_revoke_failed',
    });
  });

  it('only treats a provider-defined invalid-token response as already revoked', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'invalid_token' }), {
        status: 400,
      })) as unknown as typeof fetch;
    await expect(revokeEmailOAuthToken('resend', 'refresh-token')).resolves.toBe('already_revoked');

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'invalid_client' }), {
        status: 400,
      })) as unknown as typeof fetch;
    await expect(revokeEmailOAuthToken('resend', 'refresh-token')).rejects.toMatchObject({
      code: 'oauth_revoke_failed',
    });

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'invalid_token' }), {
        status: 401,
      })) as unknown as typeof fetch;
    await expect(revokeEmailOAuthToken('resend', 'refresh-token')).rejects.toMatchObject({
      code: 'oauth_revoke_failed',
    });
  });

  it('distinguishes an invalid refresh grant from a transient provider outage', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: 'invalid_grant',
          error_description: 'Refresh token is no longer valid.',
        }),
        { status: 400 },
      )) as unknown as typeof fetch;
    await expect(
      refreshEmailOAuthToken('resend', 'expired', ['full_access']),
    ).rejects.toMatchObject({
      code: 'oauth_reauthorization_required',
      httpStatus: 409,
    });

    globalThis.fetch = (async () => new Response('{}', { status: 503 })) as unknown as typeof fetch;
    await expect(
      refreshEmailOAuthToken('resend', 'still-valid', ['full_access']),
    ).rejects.toMatchObject({
      code: 'oauth_provider_unavailable',
      httpStatus: 503,
    });
  });

  it('treats refresh transport and malformed success responses as temporary provider failures', async () => {
    globalThis.fetch = (async () => {
      throw new Error('socket reset');
    }) as unknown as typeof fetch;
    await expect(
      refreshEmailOAuthToken('resend', 'still-valid', ['full_access']),
    ).rejects.toMatchObject({
      code: 'oauth_provider_unavailable',
      httpStatus: 503,
    });

    globalThis.fetch = (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch;
    await expect(
      refreshEmailOAuthToken('resend', 'still-valid', ['full_access']),
    ).rejects.toMatchObject({
      code: 'oauth_provider_unavailable',
      httpStatus: 503,
    });

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          access_token: 'access-2',
          refresh_token: 'refresh-2',
          expires_in: 0,
          scope: 'full_access',
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await expect(
      refreshEmailOAuthToken('resend', 'still-valid', ['full_access']),
    ).rejects.toMatchObject({
      code: 'oauth_provider_unavailable',
      httpStatus: 503,
    });
  });
});
