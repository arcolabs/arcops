import { describe, expect, it } from 'bun:test';

import { cloudflareDnsReadback, isAdvisoryDnsRecord } from './provider-api';

const recommended = [
  { type: 'MX', name: 'cf-bounce.example.com', value: 'route1.mx.cloudflare.net.', priority: 48 },
  {
    type: 'TXT',
    name: 'cf-bounce.example.com',
    value: '"v=spf1 include:_spf.mx.cloudflare.net ~all"',
  },
  { type: 'TXT', name: 'cf-bounce._domainkey.example.com', value: '"v=DKIM1; p=ABC"' },
  { type: 'TXT', name: '_dmarc.example.com', value: '"v=DMARC1; p=reject;"' },
];

describe('cloudflareDnsReadback', () => {
  it('reports the live DMARC policy instead of the recommended one', () => {
    const result = cloudflareDnsReadback(recommended, [
      {
        type: 'MX',
        name: 'cf-bounce.example.com',
        content: 'route1.mx.cloudflare.net',
        priority: 48,
      },
      {
        type: 'TXT',
        name: 'cf-bounce.example.com',
        content: 'v=spf1 include:_spf.mx.cloudflare.net ~all',
      },
      { type: 'TXT', name: 'cf-bounce._domainkey.example.com', content: '"v=DKIM1; p=ABC"' },
      { type: 'TXT', name: '_dmarc.example.com', content: '"v=DMARC1; p=none;"' },
    ]);
    expect(result.map((record) => record.status)).toEqual([
      'present',
      'present',
      'present',
      'present',
    ]);
    expect(result[3]?.value).toBe('"v=DMARC1; p=none;"');
  });

  it('marks missing records required and differing values conflict', () => {
    const result = cloudflareDnsReadback(recommended, [
      { type: 'MX', name: 'cf-bounce.example.com', content: 'other.mx.example.net', priority: 10 },
      { type: 'TXT', name: 'cf-bounce._domainkey.example.com', content: '"v=DKIM1; p=XYZ"' },
    ]);
    expect(result.map((record) => record.status)).toEqual([
      'conflict',
      'required',
      'conflict',
      'required',
    ]);
  });

  it('treats a missing DMARC record as advisory, not blocking', () => {
    const result = cloudflareDnsReadback(recommended, []);
    const blocking = result.filter(
      (record) => record.status !== 'present' && !isAdvisoryDnsRecord(record),
    );
    expect(blocking.map((record) => record.name)).not.toContain('_dmarc.example.com');
    expect(result.find((record) => record.name === '_dmarc.example.com')?.status).toBe('required');
  });
});
