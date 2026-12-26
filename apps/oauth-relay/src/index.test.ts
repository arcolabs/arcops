import { afterEach, describe, expect, it } from 'bun:test';

import worker from './index';

const originalFetch = globalThis.fetch;
const env = {
  CLOUDFLARE_OAUTH_CLIENT_ID: 'client:id',
  CLOUDFLARE_OAUTH_CLIENT_SECRET: 'client secret',
  RELAY_AUTH_SECRET: 'relay-secret',
} satisfies Env;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function request(path: string, body: URLSearchParams, secret = 'relay-secret'): Request {
  return new Request(`https://relay.example${path}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${secret}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });
}

describe('Cloudflare OAuth relay', () => {
  it('rejects callers without the relay secret', async () => {
    const response = await worker.fetch(
      request('/oauth/token', new URLSearchParams(), 'wrong'),
      env,
    );
    expect(response.status).toBe(401);
  });

  it('forwards a valid code exchange only to the fixed token endpoint', async () => {
    let captured: { url: string; init?: RequestInit } | null = null;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      captured = { url: String(url), init };
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    }) as typeof fetch;
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: 'code-1',
      redirect_uri: 'https://arcops.cc/api/email/oauth/cloudflare_email/callback',
      code_verifier: 'verifier-1',
    });

    const response = await worker.fetch(request('/oauth/token', body), env);

    const call = captured as { url: string; init?: RequestInit } | null;
    expect(response.status).toBe(400);
    expect(call?.url).toBe('https://dash.cloudflare.com/oauth2/token');
    expect(call?.init?.body).toBe(body.toString());
    expect((call?.init?.headers as Record<string, string>).Authorization).toBe(
      `Basic ${btoa('client%3Aid:client+secret')}`,
    );
  });

  it('rejects unknown form fields before contacting Cloudflare', async () => {
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response('{}');
    }) as unknown as typeof fetch;
    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: 'refresh-1',
      upstream_url: 'https://example.com',
    });

    const response = await worker.fetch(request('/oauth/token', body), env);

    expect(response.status).toBe(400);
    expect(called).toBe(false);
  });

  it('forwards revoke requests to the fixed revoke endpoint', async () => {
    let capturedUrl = '';
    globalThis.fetch = (async (url: string | URL | Request) => {
      capturedUrl = String(url);
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    const response = await worker.fetch(
      request(
        '/oauth/revoke',
        new URLSearchParams({
          token: 'refresh-1',
          token_type_hint: 'refresh_token',
        }),
      ),
      env,
    );

    expect(response.status).toBe(200);
    expect(capturedUrl).toBe('https://dash.cloudflare.com/oauth2/revoke');
  });
});
