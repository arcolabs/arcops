import { describe, expect, it } from 'bun:test';

import {
  canonicalPageUrl,
  cleanPageMappingDrafts,
  parseSourcePaths,
  replacePageMapping,
  type PageMapping,
} from './source-mapping-draft';

describe('canonicalPageUrl', () => {
  it('strips query and hash and drops trailing slashes except at the root', () => {
    expect(canonicalPageUrl('https://example.com/pricing///?utm_source=test#plans')).toBe(
      'https://example.com/pricing',
    );
    expect(canonicalPageUrl('https://example.com/?utm_source=test#top')).toBe(
      'https://example.com/',
    );
  });
});

describe('parseSourcePaths', () => {
  it('trims paths and drops empty lines', () => {
    expect(parseSourcePaths(' apps/web/page.tsx\n\n  apps/web/content/**  \n')).toEqual([
      'apps/web/page.tsx',
      'apps/web/content/**',
    ]);
  });
});

describe('cleanPageMappingDrafts', () => {
  it('drops rows without paths and de-duplicates canonical URLs in order', () => {
    expect(
      cleanPageMappingDrafts([
        { page_url: 'https://example.com/pricing/?x=1', source_paths: 'apps/web/pricing.tsx' },
        { page_url: 'https://example.com/empty', source_paths: '  \n' },
        { page_url: 'https://example.com/pricing#plans', source_paths: 'apps/web/pricing/**' },
      ]),
    ).toEqual([
      {
        page_url: 'https://example.com/pricing',
        source_paths: ['apps/web/pricing.tsx', 'apps/web/pricing/**'],
      },
    ]);
  });
});

describe('replacePageMapping', () => {
  it('replaces one canonical URL row and keeps every other row untouched and in order', () => {
    const first: PageMapping = {
      page_url: 'https://example.com/',
      source_paths: ['apps/web/layout.tsx'],
    };
    const second: PageMapping = {
      page_url: 'https://example.com/pricing',
      source_paths: ['apps/web/pricing.tsx'],
    };
    const third: PageMapping = {
      page_url: 'https://example.com/about',
      source_paths: ['apps/web/about.tsx'],
    };

    expect(
      replacePageMapping([first, second, third], 'https://example.com/pricing/?x=1#plans', [
        'apps/web/routes/pricing.tsx',
      ]),
    ).toEqual([
      first,
      {
        page_url: 'https://example.com/pricing',
        source_paths: ['apps/web/routes/pricing.tsx'],
      },
      third,
    ]);
  });
});
