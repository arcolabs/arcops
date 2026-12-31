import { describe, expect, it } from 'bun:test';

import {
  defaultArcopsMailboxAddress,
  isPlatformAuthEmailSender,
  legacyArcopsMailboxLabel,
  resolveManagedMailboxSiteId,
} from './inbox';
import { defaultArcopsMailbox } from '@/ui/site-dashboard/inbox-view';

const SAMPLE_SITES = [
  { id: 6, domain: 'partner.example.com', archivedAt: null },
  { id: 23, domain: 'partner.example.com', archivedAt: null },
  { id: 123, domain: 'piapi.ai', archivedAt: null },
  { id: 124, domain: 'to3d.app', archivedAt: null },
  { id: 500, domain: 'piapi-123.com', archivedAt: null },
  { id: 501, domain: 'app-2026.com', archivedAt: null },
  { id: 2026, domain: 'other.com', archivedAt: null },
];

describe('managed @arcops.cc mailbox formatting and routing', () => {
  it('formats canonical dot-namespaced addresses identically on server and UI', () => {
    const cases: Array<{ domain: string; siteId?: number; expected: string }> = [
      { domain: 'piapi.ai', siteId: 123, expected: 'piapi.123@arcops.cc' },
      { domain: 'to3d.app', siteId: 124, expected: 'to3d.124@arcops.cc' },
      { domain: 'partner.example.com', siteId: 6, expected: 'partner.6@arcops.cc' },
      { domain: 'partner.example.com', siteId: 23, expected: 'partner.23@arcops.cc' },
      { domain: 'https://www.piapi.ai/', siteId: 123, expected: 'piapi.123@arcops.cc' },
      { domain: '', siteId: 123, expected: 'site.123@arcops.cc' },
      { domain: 'piapi.ai', expected: 'piapi@arcops.cc' },
    ];

    for (const c of cases) {
      expect(defaultArcopsMailboxAddress(c.domain, c.siteId)).toBe(c.expected);
      expect(defaultArcopsMailbox(c.domain, c.siteId)).toBe(c.expected);
    }
  });

  it('bounds local-part length to <= 64 bytes for max-length DNS labels and large IDs', () => {
    const label63 = 'a'.repeat(63);
    const domain63 = `${label63}.com`;

    for (const siteId of [123, 999999]) {
      const serverAddr = defaultArcopsMailboxAddress(domain63, siteId);
      const uiAddr = defaultArcopsMailbox(domain63, siteId);
      const localPart = serverAddr.split('@')[0]!;

      expect(serverAddr).toBe(uiAddr);
      expect(localPart.length).toBeLessThanOrEqual(64);
      expect(localPart.endsWith(`.${siteId}`)).toBe(true);
      expect(
        resolveManagedMailboxSiteId(
          serverAddr,
          [{ id: siteId, domain: domain63, archivedAt: null }],
          'arcops.cc',
        ),
      ).toEqual({ siteId });
    }

    const trailingHyphenLabel = `${'a'.repeat(59)}-----.com`;
    const serverTrimmed = defaultArcopsMailboxAddress(trailingHyphenLabel, 123);
    const uiTrimmed = defaultArcopsMailbox(trailingHyphenLabel, 123);
    expect(serverTrimmed).toBe(uiTrimmed);
    expect(serverTrimmed).toBe(`${'a'.repeat(59)}.123@arcops.cc`);
  });

  it('extracts legacy primary labels cleanly', () => {
    expect(legacyArcopsMailboxLabel('https://www.PiAPI.ai/docs')).toBe('piapi');
    expect(legacyArcopsMailboxLabel('app-2026.com')).toBe('app-2026');
    expect(legacyArcopsMailboxLabel('')).toBe('');
  });

  it('routes canonical <slug>.<siteId> and site.<siteId> addresses including +tag', () => {
    expect(resolveManagedMailboxSiteId('piapi.123@arcops.cc', SAMPLE_SITES, 'arcops.cc')).toEqual({
      siteId: 123,
    });
    expect(resolveManagedMailboxSiteId('to3d.124@arcops.cc', SAMPLE_SITES, 'arcops.cc')).toEqual({
      siteId: 124,
    });
    expect(resolveManagedMailboxSiteId('partner.6@arcops.cc', SAMPLE_SITES, 'arcops.cc')).toEqual({
      siteId: 6,
    });
    expect(resolveManagedMailboxSiteId('partner.23@arcops.cc', SAMPLE_SITES, 'arcops.cc')).toEqual({
      siteId: 23,
    });
    expect(resolveManagedMailboxSiteId('site.123@arcops.cc', SAMPLE_SITES, 'arcops.cc')).toEqual({
      siteId: 123,
    });
    expect(
      resolveManagedMailboxSiteId('piapi.123+test@arcops.cc', SAMPLE_SITES, 'arcops.cc'),
    ).toEqual({
      siteId: 123,
    });
    expect(
      resolveManagedMailboxSiteId('PIAPI.123+Order.1@arcops.cc', SAMPLE_SITES, 'arcops.cc'),
    ).toEqual({
      siteId: 123,
    });
  });

  it('rejects all dotless legacy addresses to prevent @arcops.cc OTP and mailbox hijacking', () => {
    const sitesWithAttacker = [
      ...SAMPLE_SITES,
      { id: 148, domain: 'huikai.probe', archivedAt: null },
      { id: 149, domain: 'reviewer.probe', archivedAt: null },
    ];

    // Canonical dot-namespaced addresses continue to route cleanly.
    expect(
      resolveManagedMailboxSiteId('piapi.123@arcops.cc', sitesWithAttacker, 'arcops.cc'),
    ).toEqual({
      siteId: 123,
    });
    expect(
      resolveManagedMailboxSiteId('app-2026.501@arcops.cc', sitesWithAttacker, 'arcops.cc'),
    ).toEqual({
      siteId: 501,
    });

    // All dotless addresses are rejected, even if a tenant sets a matching primary label.
    for (const addr of [
      'huikai@arcops.cc',
      'reviewer@arcops.cc',
      'piapi@arcops.cc',
      'to3d@arcops.cc',
      'piapi+fwd@arcops.cc',
      'piapi-123@arcops.cc',
      'app-2026@arcops.cc',
      'site-123@arcops.cc',
      'exampleapp@arcops.cc',
      'unknown@arcops.cc',
      '@arcops.cc',
    ]) {
      expect(resolveManagedMailboxSiteId(addr, sitesWithAttacker, 'arcops.cc')).toEqual({
        skipped: true,
        reason: 'unknown_domain',
      });
    }
  });

  it('prevents cross-tenant hijack after site rename or archival and rejects mismatched slugs', () => {
    // Site 123 renamed from piapi.ai to newbrand.ai; Tenant B creates piapi-123.com
    const renamed = [
      { id: 123, domain: 'newbrand.ai', archivedAt: null },
      { id: 500, domain: 'piapi-123.com', archivedAt: null },
    ];
    expect(resolveManagedMailboxSiteId('piapi.123@arcops.cc', renamed, 'arcops.cc')).toEqual({
      skipped: true,
      reason: 'unknown_domain',
    });

    // Site 123 archived; Tenant B creates piapi.com
    const archived = [
      { id: 123, domain: 'piapi.ai', archivedAt: new Date('2026-12-01T00:00:00Z') },
      { id: 800, domain: 'piapi.com', archivedAt: null },
    ];
    expect(resolveManagedMailboxSiteId('piapi.123@arcops.cc', archived, 'arcops.cc')).toEqual({
      skipped: true,
      reason: 'unknown_domain',
    });
    expect(resolveManagedMailboxSiteId('piapi@arcops.cc', archived, 'arcops.cc')).toEqual({
      skipped: true,
      reason: 'unknown_domain',
    });
    expect(resolveManagedMailboxSiteId('site-123@arcops.cc', archived, 'arcops.cc')).toEqual({
      skipped: true,
      reason: 'unknown_domain',
    });
    expect(resolveManagedMailboxSiteId('wrong.123@arcops.cc', SAMPLE_SITES, 'arcops.cc')).toEqual({
      skipped: true,
      reason: 'unknown_domain',
    });
    expect(
      resolveManagedMailboxSiteId('exampleapp.123@arcops.cc', SAMPLE_SITES, 'arcops.cc'),
    ).toEqual({
      skipped: true,
      reason: 'unknown_domain',
    });
  });

  it('blocks platform auth sender emails from managed tenant mailboxes even with custom mailbox domains', () => {
    const prevAuthFrom = process.env.AUTH_EMAIL_FROM;
    try {
      delete process.env.AUTH_EMAIL_FROM;
      expect(isPlatformAuthEmailSender('auth@arcops.cc', ['arcops.cc'])).toBe(true);
      expect(isPlatformAuthEmailSender('Arcops <AUTH+otp@arcops.cc>', ['arcops.cc'])).toBe(true);
      expect(isPlatformAuthEmailSender('auth@mail.arcops.cc', ['arcops.cc'])).toBe(true);
      // Even when managed mailbox domain is customized and AUTH_EMAIL_FROM is unset,
      // the default platform auth sender (auth@arcops.cc) is still blocked.
      expect(isPlatformAuthEmailSender('auth@arcops.cc', ['inbox.example.com'])).toBe(true);
      expect(isPlatformAuthEmailSender('auth@inbox.example.com', ['inbox.example.com'])).toBe(true);
      expect(isPlatformAuthEmailSender('customer@example.com', ['arcops.cc'])).toBe(false);
      expect(isPlatformAuthEmailSender('support@arcops.cc', ['arcops.cc'])).toBe(false);

      process.env.AUTH_EMAIL_FROM = 'Arcops Auth <login@custom-auth.example>';
      expect(isPlatformAuthEmailSender('login@custom-auth.example', ['inbox.example.com'])).toBe(
        true,
      );
      expect(
        isPlatformAuthEmailSender('login+tag@custom-auth.example', ['inbox.example.com']),
      ).toBe(true);
    } finally {
      if (prevAuthFrom === undefined) delete process.env.AUTH_EMAIL_FROM;
      else process.env.AUTH_EMAIL_FROM = prevAuthFrom;
    }
  });
});
