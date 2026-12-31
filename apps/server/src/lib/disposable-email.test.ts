import { describe, expect, test } from 'bun:test';
import { APIError } from 'better-auth/api';

import {
  DISPOSABLE_EMAIL_DOMAINS,
  DISPOSABLE_EMAIL_ERROR_CODE,
  DISPOSABLE_EMAIL_ERROR_MESSAGE,
  assertAllowedNewUserEmail,
  assertAllowedOtpEmail,
  extractNormalizedEmailDomain,
  isDisposableEmail,
} from '@/lib/disposable-email';

describe('extractNormalizedEmailDomain', () => {
  test('normalizes whitespace, case, and trailing dots', () => {
    expect(extractNormalizedEmailDomain('  Bot@GuerrillaMailBlock.COM.  ')).toBe(
      'guerrillamailblock.com',
    );
    expect(extractNormalizedEmailDomain('user@sub.euploading.com')).toBe('sub.euploading.com');
  });

  test('returns null for malformed addresses', () => {
    expect(extractNormalizedEmailDomain('')).toBeNull();
    expect(extractNormalizedEmailDomain('not-an-email')).toBeNull();
    expect(extractNormalizedEmailDomain('@guerrillamail.com')).toBeNull();
    expect(extractNormalizedEmailDomain('user@')).toBeNull();
    expect(extractNormalizedEmailDomain('a@b@guerrillamail.com')).toBeNull();
    expect(extractNormalizedEmailDomain('user@.guerrillamail.com')).toBeNull();
    expect(extractNormalizedEmailDomain('user@guerrilla..mail.com')).toBeNull();
  });
});

describe('isDisposableEmail', () => {
  test('blocks exact matches for all listed disposable domains', () => {
    for (const domain of DISPOSABLE_EMAIL_DOMAINS) {
      expect(isDisposableEmail(`signup@${domain}`)).toBe(true);
    }
  });

  test('normalizes uppercase, surrounding whitespace, and trailing dot', () => {
    expect(isDisposableEmail('  USER+tag@EUPLOADING.COM  ')).toBe(true);
    expect(isDisposableEmail('Bot@GuerrillaMailBlock.com.')).toBe(true);
    expect(isDisposableEmail('TEST@MAILINATOR.COM')).toBe(true);
  });

  test('blocks subdomains of disposable domains', () => {
    expect(isDisposableEmail('bot@sub.guerrillamail.com')).toBe(true);
    expect(isDisposableEmail('bot@a.b.sharklasers.com')).toBe(true);
    expect(isDisposableEmail('bot@mail.yopmail.com')).toBe(true);
    expect(isDisposableEmail('bot@relay.burnermail.io')).toBe(true);
  });

  test('allows legitimate domains and avoids partial-label suffix false positives', () => {
    const allowed = [
      'founder@gmail.com',
      'kai@arcops.cc',
      'support@exampleorg.dev',
      'alice@acme-corp.co.uk',
      'ops@notguerrillamail.com',
      'user@my-yopmail.com',
      'team@supermailinator.com',
      'info@custom-tempmail.com',
      'malformed-no-at-sign',
    ];
    for (const email of allowed) {
      expect(isDisposableEmail(email)).toBe(false);
    }
  });
});

describe('assertAllowedOtpEmail', () => {
  test('rejects new disposable email signup with HTTP 400 APIError', async () => {
    let queried: string | undefined;
    let thrown: unknown;
    try {
      await assertAllowedOtpEmail('  Bot@Sub.GuerrillaMailBlock.com ', async (normalized) => {
        queried = normalized;
        return false;
      });
    } catch (err) {
      thrown = err;
    }

    expect(queried).toBe('bot@sub.guerrillamailblock.com');
    expect(thrown).toBeInstanceOf(APIError);
    const apiErr = thrown as APIError;
    expect(apiErr.statusCode).toBe(400);
    expect(apiErr.body?.code).toBe(DISPOSABLE_EMAIL_ERROR_CODE);
    expect(apiErr.body?.message).toBe(DISPOSABLE_EMAIL_ERROR_MESSAGE);
  });

  test('allows existing account on a blocked domain to sign in via OTP', async () => {
    let queried: string | undefined;
    await assertAllowedOtpEmail('Existing@BurnerMail.io', async (normalized) => {
      queried = normalized;
      return true;
    });
    expect(queried).toBe('existing@burnermail.io');
  });

  test('skips DB lookup for legitimate email domains', async () => {
    let called = false;
    await assertAllowedOtpEmail('founder@gmail.com', async () => {
      called = true;
      return false;
    });
    expect(called).toBe(false);
  });
});

describe('assertAllowedNewUserEmail (OAuth & new user creation hook)', () => {
  test('rejects first-time OAuth user creation with disposable email (HTTP 400)', () => {
    let thrown: unknown;
    try {
      assertAllowedNewUserEmail('OAuthBot@euploading.com');
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(APIError);
    const apiErr = thrown as APIError;
    expect(apiErr.statusCode).toBe(400);
    expect(apiErr.body?.code).toBe(DISPOSABLE_EMAIL_ERROR_CODE);
    expect(apiErr.body?.message).toBe(DISPOSABLE_EMAIL_ERROR_MESSAGE);
  });

  test('allows first-time OAuth user creation with legitimate email', () => {
    expect(() => assertAllowedNewUserEmail('kai@arcops.cc')).not.toThrow();
    expect(() => assertAllowedNewUserEmail('founder@gmail.com')).not.toThrow();
  });
});
