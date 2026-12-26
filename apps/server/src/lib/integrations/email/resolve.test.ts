// Resolution matrix for the S8b/S2E email-provider seam (design §3.1/§3.5).
// Covers: row -> provider construction (resend + cloudflare_email), and every
// structured failure mode (missing config / decrypt failure / invalid JSON /
// zod rejection / unknown provider). A missing row may use only a site-owned
// legacy Cloudflare pair; the removed global fallback is covered by
// cloudflare-legacy-ownership.test.ts and the real Postgres delivery suite.

import { describe, it, expect, beforeAll } from 'bun:test';

import { encrypt } from '@/lib/crypto';
import { emailProviderFromRow } from '@/lib/integrations/email/factory';
import { CloudflareEmailProvider } from '@/lib/integrations/email/cloudflare';
import { ResendEmailProvider } from '@/lib/integrations/email/resend';

beforeAll(() => {
  // crypto.ts reads the key lazily on first use; a fixed test key keeps the
  // fixtures deterministic and away from any on-disk .appkey.
  process.env.ENCRYPTION_KEY = 'a'.repeat(64);
});

function enc(config: unknown): string {
  const out = encrypt(JSON.stringify(config));
  if (!out) throw new Error('test encrypt failed');
  return out;
}

describe('emailProviderFromRow', () => {
  it('builds a ResendEmailProvider from a valid resend row', () => {
    const p = emailProviderFromRow({
      provider: 'resend',
      encryptedConfig: enc({
        apiKey: 're_123',
        signingSecret: 'whsec_abc',
        fromDomain: 'mail.example.com',
      }),
    });
    expect(p).toBeInstanceOf(ResendEmailProvider);
    expect(p.provider).toBe('resend');
  });

  it('builds a CloudflareEmailProvider from a valid cloudflare_email row', () => {
    const p = emailProviderFromRow({
      provider: 'cloudflare_email',
      encryptedConfig: enc({ accountId: 'acct-1', token: 'tok-1', signingSecret: 's-1' }),
    });
    expect(p).toBeInstanceOf(CloudflareEmailProvider);
    expect(p.provider).toBe('cloudflare_email');
  });

  it('throws integration_config_missing when the row has no ciphertext', () => {
    expect(() => emailProviderFromRow({ provider: 'resend', encryptedConfig: null })).toThrow(
      'integration_config_missing',
    );
  });

  it('throws integration_config_decrypt_failed on undecryptable ciphertext', () => {
    expect(() =>
      emailProviderFromRow({ provider: 'resend', encryptedConfig: '!!!not-base64-gcm!!!' }),
    ).toThrow('integration_config_decrypt_failed');
  });

  it('throws integration_config_invalid_json when the plaintext is not JSON', () => {
    // encrypt() of a non-JSON string decrypts fine but JSON.parse fails.
    const ciphertext = encrypt('this is not json');
    expect(() => emailProviderFromRow({ provider: 'resend', encryptedConfig: ciphertext })).toThrow(
      'integration_config_invalid_json',
    );
  });

  it('throws integration_config_invalid on a zod rejection (missing signingSecret)', () => {
    expect(() =>
      emailProviderFromRow({
        provider: 'resend',
        encryptedConfig: enc({ apiKey: 're_123', fromDomain: 'mail.example.com' }),
      }),
    ).toThrow(/integration_config_invalid: resend/);
  });

  it('throws integration_config_invalid on a zod rejection (empty token)', () => {
    expect(() =>
      emailProviderFromRow({
        provider: 'cloudflare_email',
        encryptedConfig: enc({ accountId: 'acct-1', token: '', signingSecret: 's-1' }),
      }),
    ).toThrow(/integration_config_invalid: cloudflare_email/);
  });

  it('throws integration_config_unknown_provider for a provider with no schema', () => {
    expect(() =>
      emailProviderFromRow({ provider: 'mailgun', encryptedConfig: enc({ apiKey: 'x' }) }),
    ).toThrow('integration_config_unknown_provider');
  });
});
