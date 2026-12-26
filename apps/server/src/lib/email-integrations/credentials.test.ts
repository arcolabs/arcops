import { beforeAll, describe, expect, it } from 'bun:test';

import {
  decryptEmailCredentials,
  decryptEmailWebhookCredentials,
  encryptEmailCredentials,
  encryptEmailWebhookCredentials,
} from './credentials';

beforeAll(() => {
  process.env.ENCRYPTION_KEY = 'a'.repeat(64);
});

describe('email credential storage', () => {
  it('reads webhook material from an active provider bundle', () => {
    const ciphertext = encryptEmailCredentials({
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      tokenType: 'Bearer',
      scope: ['full_access'],
      webhookId: 'webhook-1',
      webhookSigningSecret: 'whsec_1',
    });

    expect(decryptEmailWebhookCredentials(ciphertext)).toEqual({
      webhookId: 'webhook-1',
      webhookSigningSecret: 'whsec_1',
    });
  });

  it('keeps only webhook verification material after OAuth revocation', () => {
    const ciphertext = encryptEmailWebhookCredentials({
      kind: 'webhook_only',
      webhookId: 'webhook-1',
      webhookSigningSecret: 'whsec_1',
    });

    expect(decryptEmailWebhookCredentials(ciphertext)).toEqual({
      webhookId: 'webhook-1',
      webhookSigningSecret: 'whsec_1',
    });
    expect(() => decryptEmailCredentials(ciphertext)).toThrow('invalid format');
  });

  it('retains a bounded previous webhook secret window without making it an access grant', () => {
    const previousWebhookSecrets = [
      {
        webhookId: 'webhook-old',
        signingSecret: 'whsec_old',
        expiresAt: '2026-08-31T00:00:00.000Z',
      },
    ];
    const ciphertext = encryptEmailWebhookCredentials({
      kind: 'webhook_only',
      webhookId: 'webhook-current',
      webhookSigningSecret: 'whsec_current',
      previousWebhookSecrets,
    });
    expect(decryptEmailWebhookCredentials(ciphertext)).toEqual({
      webhookId: 'webhook-current',
      webhookSigningSecret: 'whsec_current',
      previousWebhookSecrets,
    });
    expect(() => decryptEmailCredentials(ciphertext)).toThrow('invalid format');
  });

  it('rejects malformed encrypted provider bundles', () => {
    const ciphertext = encryptEmailCredentials({
      accessToken: 'access-token',
      tokenType: 'Bearer',
      scope: Array.from({ length: 51 }, (_, index) => `scope-${index}`),
    });
    expect(() => decryptEmailCredentials(ciphertext)).toThrow('invalid format');
  });

  it('rejects unbounded previous webhook secret history', () => {
    const ciphertext = encryptEmailCredentials({
      accessToken: 'access-token',
      tokenType: 'Bearer',
      scope: ['full_access'],
      previousWebhookSecrets: Array.from({ length: 6 }, (_, index) => ({
        signingSecret: `whsec_${index}`,
        expiresAt: '2026-08-31T00:00:00.000Z',
      })),
    });
    expect(() => decryptEmailCredentials(ciphertext)).toThrow('invalid format');
  });
});
