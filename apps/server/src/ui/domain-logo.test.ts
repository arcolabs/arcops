import { describe, expect, test } from 'bun:test';

import { logoDevUrl, productLogoSources } from '@/ui/domain-logo';

describe('logoDevUrl', () => {
  test('builds a client-safe Logo.dev URL from a domain', () => {
    const result = logoDevUrl('WWW.Example.com:8443', 32);
    const url = new URL(result!);

    expect(url.origin).toBe('https://img.logo.dev');
    expect(url.pathname).toBe('/www.example.com');
    expect(url.searchParams.get('token')).toMatch(/^pk_/);
    expect(url.searchParams.get('size')).toBe('32');
    expect(url.searchParams.get('format')).toBe('png');
    expect(url.searchParams.get('retina')).toBe('true');
    expect(url.searchParams.get('fallback')).toBe('404');
  });

  test('normalizes full URLs and rejects invalid input', () => {
    expect(new URL(logoDevUrl('https://Docs.Example.com/path', 24)!).pathname).toBe(
      '/docs.example.com',
    );
    expect(logoDevUrl('', 24)).toBeNull();
    expect(logoDevUrl('https://user:pass@example.com', 24)).toBeNull();
  });

  test('does not send private or test hosts to the logo provider', () => {
    expect(logoDevUrl('localhost:8080', 24)).toBeNull();
    expect(logoDevUrl('127.0.0.1', 24)).toBeNull();
    expect(logoDevUrl('preview.internal', 24)).toBeNull();
    expect(logoDevUrl('site.test', 24)).toBeNull();
  });
});

describe('productLogoSources', () => {
  test('prefers the uploaded Product logo before the domain fallback', () => {
    const sources = productLogoSources('example.com', 38, ' https://cdn.example.com/logo.png ');

    expect(sources[0]).toBe('https://cdn.example.com/logo.png');
    expect(new URL(sources[1]!).pathname).toBe('/example.com');
  });

  test('uses the domain logo when no uploaded logo exists', () => {
    const sources = productLogoSources('example.com', 24, null);

    expect(sources).toHaveLength(1);
    expect(new URL(sources[0]!).origin).toBe('https://img.logo.dev');
  });

  test('falls back to the initial when neither source is usable', () => {
    expect(productLogoSources('localhost', 24, '  ')).toEqual([]);
  });
});
