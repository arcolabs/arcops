import { describe, expect, test } from 'bun:test';

import { gscPropertyMatchesDomain } from './gsc-property';

describe('GSC property domain boundary', () => {
  test('requires exact domain-property host equality', () => {
    expect(gscPropertyMatchesDomain('sc-domain:example.com', 'example.com')).toBe(true);
    expect(gscPropertyMatchesDomain('sc-domain:example.com', 'www.example.com')).toBe(false);
    expect(gscPropertyMatchesDomain('sc-domain:www.example.com', 'example.com')).toBe(false);
    expect(gscPropertyMatchesDomain('sc-domain:example.com', 'app.example.com')).toBe(false);
    expect(gscPropertyMatchesDomain('sc-domain:app.example.com', 'example.com')).toBe(false);
  });

  test('normalizes only scheme, path, case, and whitespace', () => {
    expect(gscPropertyMatchesDomain('https://WWW.Example.com/path', ' www.example.com ')).toBe(
      true,
    );
    expect(gscPropertyMatchesDomain('https://www.example.com/', 'example.com')).toBe(false);
  });
});
