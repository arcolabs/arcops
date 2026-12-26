import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { canonicalHostRedirect } from './canonical-host';

const ORIGINAL_ENV = {
  ARCOPS_SELF_HOSTED: process.env.ARCOPS_SELF_HOSTED,
  CANONICAL_HOST: process.env.CANONICAL_HOST,
  CANONICAL_WWW_REDIRECT_HOST: process.env.CANONICAL_WWW_REDIRECT_HOST,
};

function request(url: string, host: string, method = 'GET'): Request {
  return new Request(url, { method, headers: { host } });
}

beforeEach(() => {
  delete process.env.ARCOPS_SELF_HOSTED;
  delete process.env.CANONICAL_HOST;
  delete process.env.CANONICAL_WWW_REDIRECT_HOST;
});

afterEach(() => {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('canonicalHostRedirect', () => {
  test('defaults to no redirect when canonical host env vars are unset', () => {
    expect(
      canonicalHostRedirect(request('https://www.arcops.cc/path?x=1', 'www.arcops.cc')),
    ).toBeNull();
    expect(
      canonicalHostRedirect(request('http://localhost:8080/login', 'localhost:8080')),
    ).toBeNull();
  });

  test('disables redirect when ARCOPS_SELF_HOSTED=1 even if canonical host is set', () => {
    process.env.ARCOPS_SELF_HOSTED = '1';
    process.env.CANONICAL_HOST = 'arcops.cc';
    process.env.CANONICAL_WWW_REDIRECT_HOST = 'www.arcops.cc';

    expect(
      canonicalHostRedirect(request('https://www.arcops.cc/path?x=1', 'www.arcops.cc')),
    ).toBeNull();
  });

  test('redirects configured www host to the HTTPS canonical host with pathname and query intact', () => {
    process.env.CANONICAL_HOST = 'arcops.cc';
    process.env.CANONICAL_WWW_REDIRECT_HOST = 'www.arcops.cc';

    const response = canonicalHostRedirect(
      request(
        'http://www.arcops.cc/s/shared-token/traffic?range=30d&filter=a%2Fb#ignored',
        'www.arcops.cc',
      ),
    );

    expect(response?.status).toBe(308);
    expect(response?.headers.get('location')).toBe(
      'https://arcops.cc/s/shared-token/traffic?range=30d&filter=a%2Fb',
    );
  });

  test('derives www redirect host from CANONICAL_HOST when CANONICAL_WWW_REDIRECT_HOST is unset', () => {
    process.env.CANONICAL_HOST = 'ops.example.com';

    const response = canonicalHostRedirect(
      request('http://www.ops.example.com/inbox?tab=open', 'www.ops.example.com'),
    );

    expect(response?.status).toBe(308);
    expect(response?.headers.get('location')).toBe('https://ops.example.com/inbox?tab=open');
  });

  test('redirects POST requests with 308 so clients preserve the method and body', () => {
    process.env.CANONICAL_HOST = 'arcops.cc';

    const response = canonicalHostRedirect(
      request('https://www.arcops.cc/api/webhooks/stripe', 'www.arcops.cc', 'POST'),
    );

    expect(response?.status).toBe(308);
    expect(response?.headers.get('location')).toBe('https://arcops.cc/api/webhooks/stripe');
  });

  test('redirects the root and accepts a host port without changing the target port', () => {
    process.env.CANONICAL_HOST = 'arcops.cc';

    const response = canonicalHostRedirect(
      request('http://www.arcops.cc:8080/?utm_source=share', 'WWW.ARCOPS.CC:8080'),
    );

    expect(response?.status).toBe(308);
    expect(response?.headers.get('location')).toBe('https://arcops.cc/?utm_source=share');
  });

  test('leaves apex, other hosts, and lookalike hosts to the app', () => {
    process.env.CANONICAL_HOST = 'arcops.cc';
    process.env.CANONICAL_WWW_REDIRECT_HOST = 'www.arcops.cc';

    expect(canonicalHostRedirect(request('https://arcops.cc/path?x=1', 'arcops.cc'))).toBeNull();
    expect(
      canonicalHostRedirect(request('https://example.com/path?x=1', 'example.com')),
    ).toBeNull();
    expect(
      canonicalHostRedirect(
        request('https://www.arcops.cc.evil.example/path', 'www.arcops.cc.evil.example'),
      ),
    ).toBeNull();
  });
});
