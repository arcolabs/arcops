import { describe, expect, test } from 'bun:test';

import type { ResolvedShareLink } from '@/lib/share-links-shared';
import { presentPublicSharedReport, publicSharedReportHead } from './public-shared-report';
import { loadPublicSharedReportFromServer } from './public-shared-report.server';

const resolvedShareLink: ResolvedShareLink = {
  siteId: 42,
  orgId: 'org_private',
  siteName: 'Acme Analytics',
  siteDomain: 'acme.example',
  siteLogoUrl: 'https://acme.example/logo.png',
  hasGsc: true,
  hasStripe: true,
  lastEventAt: '2026-11-08T12:00:00.000Z',
  link: {
    uid: 'sl_public',
    token: 's_private_token',
    label: 'Growth report',
    sections: ['traffic', 'search'],
    maskEmails: true,
    defaultRange: '30d',
    createdAt: '2026-11-01T12:00:00.000Z',
    updatedAt: '2026-11-02T12:00:00.000Z',
  },
};

describe('public shared report SSR', () => {
  test('loads public bootstrap data on the server without resolver secrets', async () => {
    const data = await loadPublicSharedReportFromServer('  shared-token  ', async (token) => {
      expect(token).toBe('shared-token');
      return resolvedShareLink;
    });

    expect(data).toEqual({
      site: {
        id: 42,
        name: 'Acme Analytics',
        domain: 'acme.example',
        logo_url: 'https://acme.example/logo.png',
        has_gsc: true,
        has_stripe: false,
        last_event_at: '2026-11-08T12:00:00.000Z',
      },
      share_link: {
        uid: 'sl_public',
        label: 'Growth report',
        sections: ['traffic', 'search'],
        mask_emails: true,
        default_range: '30d',
        created_at: '2026-11-01T12:00:00.000Z',
      },
      shipped_cards: [],
    });
    expect(JSON.stringify(data)).not.toContain('org_private');
    expect(JSON.stringify(data)).not.toContain('s_private_token');
  });

  test('presents multi-site portfolio bootstrap with section-scoped capability flags', async () => {
    const data = await loadPublicSharedReportFromServer('shared-portfolio', async () => ({
      ...resolvedShareLink,
      sites: [
        {
          id: 42,
          name: 'Acme Analytics',
          domain: 'acme.example',
          logoUrl: 'https://acme.example/logo.png',
          hasGsc: true,
          hasStripe: true,
          lastEventAt: '2026-11-08T12:00:00.000Z',
        },
        {
          id: 43,
          name: 'Beta Cloud',
          domain: 'beta.example',
          logoUrl: null,
          hasGsc: false,
          hasStripe: true,
          lastEventAt: null,
        },
      ],
    }));

    expect(data?.sites).toEqual([
      {
        id: 42,
        name: 'Acme Analytics',
        domain: 'acme.example',
        logo_url: 'https://acme.example/logo.png',
        has_gsc: true,
        has_stripe: false,
        last_event_at: '2026-11-08T12:00:00.000Z',
      },
      {
        id: 43,
        name: 'Beta Cloud',
        domain: 'beta.example',
        logo_url: null,
        has_gsc: false,
        has_stripe: false,
        last_event_at: null,
      },
    ]);
  });

  test('turns missing and malformed tokens into the unavailable SSR state', async () => {
    let calls = 0;
    const resolve = async () => {
      calls += 1;
      return null;
    };

    expect(await loadPublicSharedReportFromServer('', resolve)).toBeNull();
    expect(calls).toBe(0);
    expect(await loadPublicSharedReportFromServer('invalid', resolve)).toBeNull();
    expect(calls).toBe(1);

    const head = publicSharedReportHead(null);
    expect(head.meta).toContainEqual({ title: 'Shared report unavailable | Arcops' });
    expect(head.meta).toContainEqual({
      property: 'og:title',
      content: 'Shared report unavailable | Arcops',
    });
    expect(head.meta).toContainEqual({
      property: 'og:description',
      content: 'This shared report link does not exist or has been revoked.',
    });
  });

  test('fails closed to the unavailable state when server resolution errors', async () => {
    const data = await loadPublicSharedReportFromServer('shared-token', async () => {
      throw new Error('database unavailable');
    });

    expect(data).toBeNull();
  });

  test('fails closed for expired share links without recording a view', async () => {
    let viewRecorded = false;
    const expiredData = await loadPublicSharedReportFromServer(
      'shared-expired',
      async () => ({
        ...resolvedShareLink,
        link: {
          ...resolvedShareLink.link,
          expiresAt: '2020-01-01T00:00:00.000Z',
        },
      }),
      async () => {
        viewRecorded = true;
      },
    );
    expect(expiredData).toBeNull();
    expect(viewRecorded).toBe(false);

    const malformedExpiry = presentPublicSharedReport({
      ...resolvedShareLink,
      link: {
        ...resolvedShareLink.link,
        expiresAt: 'not-a-date',
      },
    });
    expect(malformedExpiry).toBeNull();
  });

  test('defaults mask_emails to true when missing on legacy link payloads and includes expires_at when valid', () => {
    const futureIso = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const presented = presentPublicSharedReport({
      ...resolvedShareLink,
      link: {
        ...resolvedShareLink.link,
        maskEmails: undefined as unknown as boolean,
        expiresAt: futureIso,
      },
    });
    expect(presented?.share_link.mask_emails).toBe(true);
    expect(presented?.share_link.expires_at).toBe(futureIso);
    expect(presented?.site.has_stripe).toBe(false);
  });
});

describe('publicSharedReportHead', () => {
  test('provides meaningful title and OpenGraph metadata from public fields', async () => {
    const data = await loadPublicSharedReportFromServer(
      'shared-token',
      async () => resolvedShareLink,
    );
    const head = publicSharedReportHead(data);
    const title = 'Growth report | Acme Analytics | Arcops';
    const description =
      'View the shared product analytics report for Acme Analytics, powered by Arcops.';

    expect(head.meta).toContainEqual({ title });
    expect(head.meta).toContainEqual({ name: 'description', content: description });
    expect(head.meta).toContainEqual({ property: 'og:title', content: title });
    expect(head.meta).toContainEqual({ property: 'og:description', content: description });
    expect(head.meta).toContainEqual({ name: 'robots', content: 'noindex, nofollow' });
    expect(JSON.stringify(head)).not.toContain('org_private');
    expect(JSON.stringify(head)).not.toContain('s_private_token');
  });
});
