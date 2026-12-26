import { afterEach, describe, expect, it } from 'bun:test';

process.env.DATABASE_URL ||= 'postgres://postgres:postgres@127.0.0.1:5432/arcops';
process.env.ENCRYPTION_KEY ||= 'a'.repeat(64);

const { GscOAuthRevokeError, revokeGoogleOAuthToken } = await import('./gsc');
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe('Google OAuth revocation', () => {
  it('calls the documented revoke endpoint and treats success as revoked', async () => {
    let requestUrl: string | null = null;
    let requestBody: BodyInit | null | undefined;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      requestUrl = String(url);
      requestBody = init?.body;
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;
    await expect(revokeGoogleOAuthToken('refresh-token')).resolves.toBe('revoked');
    expect(requestUrl as unknown as string).toBe('https://oauth2.googleapis.com/revoke');
    expect(new URLSearchParams(String(requestBody)).get('token')).toBe('refresh-token');
  });

  it('treats an unknown token as already revoked and fails closed on outages', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'invalid_token' }), {
        status: 400,
      })) as unknown as typeof fetch;
    await expect(revokeGoogleOAuthToken('old-token')).resolves.toBe('already_revoked');
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'invalid_client' }), {
        status: 400,
      })) as unknown as typeof fetch;
    await expect(revokeGoogleOAuthToken('still-live')).rejects.toBeInstanceOf(GscOAuthRevokeError);
    globalThis.fetch = (async () => new Response('', { status: 503 })) as unknown as typeof fetch;
    await expect(revokeGoogleOAuthToken('still-live')).rejects.toBeInstanceOf(GscOAuthRevokeError);
  });
});
