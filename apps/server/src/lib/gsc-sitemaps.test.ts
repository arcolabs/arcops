import { describe, expect, it } from 'bun:test';

process.env.DATABASE_URL ||= 'postgres://postgres:postgres@127.0.0.1:5432/arcops';
process.env.ENCRYPTION_KEY ||= 'a'.repeat(64);

const { normalizeGscSitemaps } = await import('./gsc');

describe('Google Search Console sitemap health', () => {
  it('normalizes sitemap warnings, errors, freshness, and submitted URL counts', () => {
    expect(
      normalizeGscSitemaps({
        sitemap: [
          {
            path: 'https://example.com/sitemap-pages.xml',
            type: 'sitemap',
            lastSubmitted: '2026-08-12T10:00:00Z',
            lastDownloaded: '2026-08-13T11:30:00Z',
            errors: '2',
            warnings: 1,
            contents: [
              { type: 'web', submitted: '42', indexed: '18' },
              { type: 'image', submitted: 8, indexed: 4 },
            ],
          },
          {
            path: 'https://example.com/sitemap-index.xml',
            type: 'sitemap',
            isPending: true,
            isSitemapsIndex: true,
            errors: 0,
            warnings: 0,
            contents: [],
          },
          { path: '', errors: 99 },
        ],
      }),
    ).toEqual([
      {
        path: 'https://example.com/sitemap-pages.xml',
        type: 'sitemap',
        isPending: false,
        isSitemapsIndex: false,
        lastSubmitted: '2026-08-12T10:00:00.000Z',
        lastDownloaded: '2026-08-13T11:30:00.000Z',
        errors: 2,
        warnings: 1,
        submittedUrls: 50,
        indexedUrls: 22,
      },
      {
        path: 'https://example.com/sitemap-index.xml',
        type: 'sitemap',
        isPending: true,
        isSitemapsIndex: true,
        lastSubmitted: null,
        lastDownloaded: null,
        errors: 0,
        warnings: 0,
        submittedUrls: 0,
        indexedUrls: 0,
      },
    ]);
  });
});
