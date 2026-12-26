import { afterEach, describe, expect, it } from 'bun:test';

import { emailAppBaseUrl, emailProviderWebhookBaseUrl } from './base-url';

const original = {
  BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
  EMAIL_WEBHOOK_BASE_URL: process.env.EMAIL_WEBHOOK_BASE_URL,
  NODE_ENV: process.env.NODE_ENV,
};

afterEach(() => {
  for (const [name, value] of Object.entries(original)) {
    if (value == null) delete process.env[name];
    else process.env[name] = value;
  }
});

describe('email provider public origins', () => {
  it('uses canonical configured origins instead of a request Host header', () => {
    process.env.BETTER_AUTH_URL = 'https://arcops.cc';
    process.env.EMAIL_WEBHOOK_BASE_URL = 'https://hooks.arcops.cc';
    const req = { headers: { host: 'attacker.invalid', 'x-forwarded-proto': 'https' } };
    expect(emailAppBaseUrl(req)).toBe('https://arcops.cc');
    expect(emailProviderWebhookBaseUrl(req)).toBe('https://hooks.arcops.cc');
  });

  it('rejects canonical URLs with credentials, paths, queries, or fragments', () => {
    process.env.BETTER_AUTH_URL = 'https://user@arcops.cc/app';
    process.env.EMAIL_WEBHOOK_BASE_URL = 'https://hooks.arcops.cc?tenant=one';
    expect(() => emailAppBaseUrl({ headers: {} })).toThrow('absolute HTTP(S) URL');
    expect(() => emailProviderWebhookBaseUrl({ headers: {} })).toThrow('absolute HTTP(S) URL');
  });

  it('falls back to a validated local request origin when no canonical URL is configured', () => {
    Reflect.set(process.env, 'NODE_ENV', 'test');
    delete process.env.BETTER_AUTH_URL;
    delete process.env.EMAIL_WEBHOOK_BASE_URL;
    expect(
      emailAppBaseUrl({
        headers: { host: 'localhost:8080', 'x-forwarded-proto': 'http' },
      }),
    ).toBe('http://localhost:8080');
  });

  it('fails closed instead of trusting request Host in production', () => {
    Reflect.set(process.env, 'NODE_ENV', 'production');
    delete process.env.BETTER_AUTH_URL;
    delete process.env.EMAIL_WEBHOOK_BASE_URL;
    const req = { headers: { host: 'attacker.invalid', 'x-forwarded-proto': 'https' } };
    expect(() => emailAppBaseUrl(req)).toThrow('BETTER_AUTH_URL must be configured');
    expect(() => emailProviderWebhookBaseUrl(req)).toThrow(
      'EMAIL_WEBHOOK_BASE_URL must be configured',
    );
  });

  it('requires HTTPS canonical origins in production', () => {
    Reflect.set(process.env, 'NODE_ENV', 'production');
    process.env.BETTER_AUTH_URL = 'http://arcops.cc';
    process.env.EMAIL_WEBHOOK_BASE_URL = 'http://arcops.cc';
    expect(() => emailAppBaseUrl({ headers: {} })).toThrow('absolute HTTPS URL');
    expect(() => emailProviderWebhookBaseUrl({ headers: {} })).toThrow('absolute HTTPS URL');
  });
});
