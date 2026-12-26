import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { encrypt } from '@/lib/crypto';
import { legacyCloudflareEmailCreds } from '@/lib/integrations/email/cloudflare';

describe('legacy Cloudflare email credential ownership', () => {
  const previous = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const key of ['ENCRYPTION_KEY', 'CF_EMAIL_ACCOUNT_ID', 'CF_EMAIL_API_TOKEN']) {
      previous.set(key, process.env[key]);
    }
    process.env.ENCRYPTION_KEY = 'c'.repeat(64);
    process.env.CF_EMAIL_ACCOUNT_ID = 'global-account-marker';
    process.env.CF_EMAIL_API_TOKEN = 'global-token-marker';
  });

  afterEach(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    previous.clear();
  });

  it('never resolves a global environment credential without an owner-bound site row', () => {
    expect(() =>
      legacyCloudflareEmailCreds({
        cfEmailAccountId: null,
        cfEmailTokenEncrypted: null,
      }),
    ).toThrow('cf_email_creds_not_configured');
  });

  it('resolves a complete site-owned credential pair as one unit', () => {
    const ciphertext = encrypt('site-token');
    expect(ciphertext).toBeTruthy();
    expect(
      legacyCloudflareEmailCreds({
        cfEmailAccountId: 'site-account',
        cfEmailTokenEncrypted: ciphertext,
      }),
    ).toEqual({ accountId: 'site-account', token: 'site-token' });
  });

  it('rejects a partial site row even when a global environment pair exists', () => {
    const ciphertext = encrypt('site-token');
    expect(() =>
      legacyCloudflareEmailCreds({
        cfEmailAccountId: 'site-account',
        cfEmailTokenEncrypted: null,
      }),
    ).toThrow('cf_email_site_creds_incomplete');
    expect(() =>
      legacyCloudflareEmailCreds({
        cfEmailAccountId: null,
        cfEmailTokenEncrypted: ciphertext,
      }),
    ).toThrow('cf_email_site_creds_incomplete');
  });
});
