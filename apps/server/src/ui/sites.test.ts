import { describe, expect, it } from 'bun:test';

import { evaluateRevenueSilence } from '@/lib/metrics/revenue-silence';
import { normalizeSiteDomain, statusChip, type SiteRow } from './sites';

function sampleSite(overrides: Partial<SiteRow> = {}): SiteRow {
  return {
    id: 1,
    name: 'Demo',
    domain: 'demo.example',
    logo_url: null,
    created_at: '2026-10-01T00:00:00Z',
    archived_at: null,
    has_allowlist: true,
    has_stripe: true,
    has_gsc: true,
    visitors_7d: 120,
    visitors_prev_7d: 100,
    visitors_wow_delta: 0.2,
    pageviews_7d: 300,
    conversions_7d: 0,
    revenue_7d_cents: 0,
    conversion_rate_7d: 0,
    last_event_at: '2026-11-23T00:00:00Z',
    last_charge_at: null,
    is_stale: false,
    is_dropping: false,
    revenue_silent: false,
    silent_revenue_days: null,
    sparkline: [],
    ...overrides,
  };
}

describe('normalizeSiteDomain', () => {
  it('normalizes valid product website URLs', () => {
    expect(normalizeSiteDomain('example.com')).toBe('example.com');
    expect(normalizeSiteDomain('https://Example.com/pricing')).toBe('example.com');
    expect(normalizeSiteDomain('http://localhost:8080')).toBe('localhost:8080');
  });

  it('rejects malformed hosts instead of accepting URL-encoded input', () => {
    expect(normalizeSiteDomain('')).toBeNull();
    expect(normalizeSiteDomain('not a domain')).toBeNull();
    expect(normalizeSiteDomain('not_a_domain')).toBeNull();
    expect(normalizeSiteDomain('ftp://example.com')).toBeNull();
    expect(normalizeSiteDomain('https://user:pass@example.com')).toBeNull();
  });
});

describe('evaluateRevenueSilence & statusChip', () => {
  const nowMs = Date.parse('2026-11-23T00:00:00Z');

  it('flags active high-traffic Stripe sites after 14+ days without succeeded charges', () => {
    const result = evaluateRevenueSilence({
      hasStripe: true,
      archivedAt: null,
      visitors7d: 250,
      conversions14d: 0,
      lastChargeAt: '2026-11-01T00:00:00Z',
      createdAt: '2026-09-01T00:00:00Z',
      nowMs,
    });
    expect(result).toEqual({ revenue_silent: true, silent_revenue_days: 22 });
    expect(statusChip(sampleSite({ ...result }))).toEqual({
      cls: 'c-warn',
      label: 'Revenue silent',
    });
  });

  it('flags established sites (>=14d) with connected Stripe and zero recorded charges', () => {
    const result = evaluateRevenueSilence({
      hasStripe: true,
      archivedAt: null,
      visitors7d: 80,
      conversions14d: 0,
      lastChargeAt: null,
      createdAt: '2026-11-05T00:00:00Z',
      nowMs,
    });
    expect(result).toEqual({ revenue_silent: true, silent_revenue_days: 18 });
  });

  it('does not flag new (<14d), low-traffic (<50 visitors), recent-charge, or archived sites', () => {
    expect(
      evaluateRevenueSilence({
        hasStripe: true,
        archivedAt: null,
        visitors7d: 300,
        conversions14d: 0,
        lastChargeAt: null,
        createdAt: '2026-11-15T00:00:00Z',
        nowMs,
      }),
    ).toEqual({ revenue_silent: false, silent_revenue_days: null });

    expect(
      evaluateRevenueSilence({
        hasStripe: true,
        archivedAt: null,
        visitors7d: 49,
        conversions14d: 0,
        lastChargeAt: '2026-10-01T00:00:00Z',
        createdAt: '2026-09-01T00:00:00Z',
        nowMs,
      }),
    ).toEqual({ revenue_silent: false, silent_revenue_days: null });

    expect(
      evaluateRevenueSilence({
        hasStripe: true,
        archivedAt: null,
        visitors7d: 500,
        conversions14d: 2,
        lastChargeAt: '2026-11-20T00:00:00Z',
        createdAt: '2026-09-01T00:00:00Z',
        nowMs,
      }),
    ).toEqual({ revenue_silent: false, silent_revenue_days: null });

    expect(
      evaluateRevenueSilence({
        hasStripe: true,
        archivedAt: '2026-11-10T00:00:00Z',
        visitors7d: 500,
        conversions14d: 0,
        lastChargeAt: '2026-10-01T00:00:00Z',
        createdAt: '2026-09-01T00:00:00Z',
        nowMs,
      }),
    ).toEqual({ revenue_silent: false, silent_revenue_days: null });
  });
});
