import { createFileRoute } from '@tanstack/react-router';

import { DOCS_PAGES } from '@/lib/docs';

const BASE_URL = 'https://arcops.cc';

const STATIC_CORE_PATHS: ReadonlyArray<{ path: string; changefreq: 'weekly' | 'monthly' }> = [
  { path: '/', changefreq: 'weekly' },
  { path: '/pricing', changefreq: 'weekly' },
  { path: '/mcp', changefreq: 'weekly' },
  { path: '/docs', changefreq: 'weekly' },
  { path: '/terms-of-service', changefreq: 'monthly' },
  { path: '/privacy-policy', changefreq: 'monthly' },
  { path: '/data-processing-addendum', changefreq: 'monthly' },
];

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function buildCoreSitemapXml(): string {
  const entries = [
    ...STATIC_CORE_PATHS,
    ...DOCS_PAGES.filter((page) => page.slug !== 'index').map((page) => ({
      path: page.path,
      changefreq: 'weekly' as const,
    })),
  ];

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...entries.map(
      (entry) =>
        `  <url><loc>${escapeXml(`${BASE_URL}${entry.path}`)}</loc><changefreq>${entry.changefreq}</changefreq></url>`,
    ),
    '</urlset>',
  ].join('\n');
}

export const Route = createFileRoute('/sitemaps/core.xml')({
  server: {
    handlers: {
      GET: async () =>
        new Response(buildCoreSitemapXml(), {
          headers: {
            'Content-Type': 'application/xml; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
          },
        }),
    },
  },
});
