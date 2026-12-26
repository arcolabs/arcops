import { afterEach, describe, expect, test } from 'bun:test';

process.env.DATABASE_URL ||= 'postgres://postgres:postgres@127.0.0.1:5432/arcops';
process.env.ENCRYPTION_KEY ||= 'a'.repeat(64);

const { refreshAccessToken } = await import('./gsc');
const { validateGscReauthorizationCandidate } = await import('./gsc-reauthorization');

const originalFetch = globalThis.fetch;
const originalClientId = process.env.GSC_OAUTH_CID;
const originalClientSecret = process.env.GSC_OAUTH_SECRET;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalClientId === undefined) delete process.env.GSC_OAUTH_CID;
  else process.env.GSC_OAUTH_CID = originalClientId;
  if (originalClientSecret === undefined) delete process.env.GSC_OAUTH_SECRET;
  else process.env.GSC_OAUTH_SECRET = originalClientSecret;
});

describe('GSC in-place reauthorization', () => {
  test('accepts the same account when every bound property remains visible', () => {
    expect(() =>
      validateGscReauthorizationCandidate({
        currentEmail: 'Owner@Example.com',
        candidateEmail: 'owner@example.com',
        boundProperties: ['sc-domain:example.com', 'https://docs.example.com/'],
        visibleProperties: [
          'https://docs.example.com/',
          'sc-domain:example.com',
          'sc-domain:other.example',
        ],
      }),
    ).not.toThrow();
  });

  test('rejects a different Google account', () => {
    expect(() =>
      validateGscReauthorizationCandidate({
        currentEmail: 'owner@example.com',
        candidateEmail: 'other@example.com',
        boundProperties: [],
        visibleProperties: [],
      }),
    ).toThrow(expect.objectContaining({ code: 'grant_binding_mismatch', status: 409 }));
  });

  test('rejects a grant that cannot see an existing property', () => {
    expect(() =>
      validateGscReauthorizationCandidate({
        currentEmail: 'owner@example.com',
        candidateEmail: 'owner@example.com',
        boundProperties: ['sc-domain:example.com'],
        visibleProperties: [],
      }),
    ).toThrow(expect.objectContaining({ code: 'grant_binding_mismatch', status: 409 }));
  });

  test('classifies Google invalid_grant without reflecting provider details', async () => {
    process.env.GSC_OAUTH_CID = 'client-id';
    process.env.GSC_OAUTH_SECRET = 'client-secret';
    globalThis.fetch = (async () =>
      Response.json(
        {
          error: 'invalid_grant',
          error_description: 'sensitive provider detail',
        },
        { status: 400 },
      )) as unknown as typeof fetch;

    await expect(refreshAccessToken('retired-refresh-token')).rejects.toMatchObject({
      code: 'credential_invalid',
      message: 'credential_invalid',
    });
  });
});
