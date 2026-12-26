import { describe, expect, test } from 'bun:test';
import {
  isBounceReferrerHost,
  isPollutedReferrerHost,
  isSelfReferrerHost,
  sanitizeReferrer,
} from './referrer-filter';

describe('referrer-filter', () => {
  test('detects self-domain and allowed_origins referrers including www variants', () => {
    const site = {
      domain: 'partner.example.com',
      allowedOrigins: ['https://app.partner.example.com', 'https://partner.example.com'],
    };
    expect(isSelfReferrerHost('partner.example.com', site)).toBe(true);
    expect(isSelfReferrerHost('www.partner.example.com', site)).toBe(true);
    expect(isSelfReferrerHost('app.partner.example.com', site)).toBe(true);
    expect(isSelfReferrerHost('google.com', site)).toBe(false);
  });

  test('detects OAuth and payment bounce hosts including wildcard subdomains', () => {
    for (const host of [
      'accounts.google.com',
      'appleid.apple.com',
      'github.com',
      'checkout.stripe.com',
      'pay.google.com',
      'app.oxapay.com',
      'checkout.paygate.to',
      'pay.waffo.com',
      'checkout.boomfi.xyz',
    ]) {
      expect(isBounceReferrerHost(host)).toBe(true);
    }
    expect(isBounceReferrerHost('google.com')).toBe(false);
    expect(isBounceReferrerHost('news.ycombinator.com')).toBe(false);
    expect(isBounceReferrerHost('reddit.com')).toBe(false);
  });

  test('sanitizeReferrer strips self and bounce referrers while preserving real referrers', () => {
    const site = { domain: 'partner.example.com', allowedOrigins: ['https://partner.example.com'] };
    expect(sanitizeReferrer('https://partner.example.com/pricing', site)).toEqual({
      referrer: null,
      referrerDomain: null,
    });
    expect(sanitizeReferrer('https://accounts.google.com/o/oauth2/auth', site)).toEqual({
      referrer: null,
      referrerDomain: null,
    });
    expect(sanitizeReferrer('https://checkout.waffo.com/pay/123', site)).toEqual({
      referrer: null,
      referrerDomain: null,
    });
    expect(sanitizeReferrer('https://www.google.com/search?q=exampleapp', site)).toEqual({
      referrer: 'https://www.google.com/search?q=exampleapp',
      referrerDomain: 'www.google.com',
    });
    expect(isPollutedReferrerHost('www.google.com', site)).toBe(false);
  });
});
