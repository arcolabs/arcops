import { afterEach, describe, expect, it } from 'bun:test';
import { createHmac, generateKeyPairSync, createPrivateKey } from 'node:crypto';

import { verifyGithubWebhookSignature } from './github-webhook-signature';

process.env.DATABASE_URL ??= 'postgres://test:test@127.0.0.1:5432/test';
const { createGithubPullRequestReadToken, createGithubReleaseToken, normalizePrivateKey } =
  await import('./github-app');

const originalEnv = {
  GITHUB_APP_ID: process.env.GITHUB_APP_ID,
  GITHUB_APP_SLUG: process.env.GITHUB_APP_SLUG,
  GITHUB_APP_CLIENT_ID: process.env.GITHUB_APP_CLIENT_ID,
  GITHUB_APP_CLIENT_SECRET: process.env.GITHUB_APP_CLIENT_SECRET,
  GITHUB_APP_PRIVATE_KEY: process.env.GITHUB_APP_PRIVATE_KEY,
  GITHUB_APP_WEBHOOK_SECRET: process.env.GITHUB_APP_WEBHOOK_SECRET,
  GITHUB_INTEGRATION_ENABLED: process.env.GITHUB_INTEGRATION_ENABLED,
  GITHUB_PUBLISH_ENABLED: process.env.GITHUB_PUBLISH_ENABLED,
  GITHUB_RELEASE_ENABLED: process.env.GITHUB_RELEASE_ENABLED,
};

afterEach(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('GitHub App webhook boundary', () => {
  it('accepts only the HMAC of the exact request bytes', () => {
    process.env.GITHUB_APP_WEBHOOK_SECRET = 'github-test-secret';
    const body = Buffer.from('{"action":"suspend"}');
    const signature = `sha256=${createHmac('sha256', 'github-test-secret').update(body).digest('hex')}`;

    expect(verifyGithubWebhookSignature(body, signature)).toBe(true);
    expect(verifyGithubWebhookSignature(Buffer.from('{"action":"unsuspend"}'), signature)).toBe(
      false,
    );
    expect(verifyGithubWebhookSignature(body, 'sha256=00')).toBe(false);
  });

  it('fails closed when the webhook secret or signature is absent', () => {
    delete process.env.GITHUB_APP_WEBHOOK_SECRET;
    expect(verifyGithubWebhookSignature(Buffer.from('{}'), undefined)).toBe(false);
  });

  it('normalizes single-escaped, double-escaped, and quoted PEM private keys from env files', () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const doubleEscaped = `'${privateKey.trim().replaceAll('\n', '\\\\n')}'`;
    const normalized = normalizePrivateKey(doubleEscaped);
    expect(normalized).toBe(privateKey.trim());
    expect(createPrivateKey(normalized).asymmetricKeyType).toBe('rsa');
  });

  it('requires Checks read access when minting a release token and passes granted check scopes', async () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    process.env.GITHUB_APP_ID = '12345';
    process.env.GITHUB_APP_SLUG = 'arcops-growth';
    process.env.GITHUB_APP_CLIENT_ID = 'Iv1.test';
    process.env.GITHUB_APP_CLIENT_SECRET = 'client-secret';
    process.env.GITHUB_APP_PRIVATE_KEY = privateKey;
    process.env.GITHUB_APP_WEBHOOK_SECRET = 'webhook-secret';
    process.env.GITHUB_INTEGRATION_ENABLED = '1';
    process.env.GITHUB_PUBLISH_ENABLED = '1';
    process.env.GITHUB_RELEASE_ENABLED = '1';

    await expect(
      createGithubReleaseToken({
        installationId: '99',
        repositoryId: '42',
        permissions: { contents: 'write', pull_requests: 'write' },
      }),
    ).rejects.toMatchObject({ code: 'github_permissions_missing', httpStatus: 409 });

    const originalFetch = globalThis.fetch;
    let capturedBody: unknown = null;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      capturedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      return Response.json({ token: 'ghs_release_token' });
    }) as typeof fetch;

    try {
      const token = await createGithubReleaseToken({
        installationId: '99',
        repositoryId: '42',
        permissions: {
          contents: 'write',
          pull_requests: 'write',
          checks: 'read',
          statuses: 'read',
        },
      });
      expect(token).toBe('ghs_release_token');
      expect(capturedBody).toEqual({
        repository_ids: [42],
        permissions: {
          contents: 'write',
          pull_requests: 'write',
          checks: 'read',
          statuses: 'read',
        },
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('mints a read-only PR reconciliation token without Checks permission while rejecting missing pull_requests access', async () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    process.env.GITHUB_APP_ID = '12345';
    process.env.GITHUB_APP_SLUG = 'arcops-growth';
    process.env.GITHUB_APP_CLIENT_ID = 'Iv1.test';
    process.env.GITHUB_APP_CLIENT_SECRET = 'client-secret';
    process.env.GITHUB_APP_PRIVATE_KEY = privateKey;
    process.env.GITHUB_APP_WEBHOOK_SECRET = 'webhook-secret';
    process.env.GITHUB_INTEGRATION_ENABLED = '1';

    await expect(
      createGithubPullRequestReadToken({
        installationId: '99',
        repositoryId: '42',
        permissions: { contents: 'read' },
      }),
    ).rejects.toMatchObject({ code: 'github_permissions_missing', httpStatus: 409 });

    const originalFetch = globalThis.fetch;
    let capturedBody: unknown = null;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      capturedBody = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      return Response.json({ token: 'ghs_pr_read_token' });
    }) as typeof fetch;

    try {
      const token = await createGithubPullRequestReadToken({
        installationId: '99',
        repositoryId: '42',
        permissions: { contents: 'write', pull_requests: 'write' },
      });
      expect(token).toBe('ghs_pr_read_token');
      expect(capturedBody).toEqual({
        repository_ids: [42],
        permissions: {
          contents: 'read',
          pull_requests: 'read',
        },
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
