import { createFileRoute } from '@tanstack/react-router';

const BASE_URL = 'https://arcops.cc';

export const Route = createFileRoute('/sitemap.xml')({
  server: {
    handlers: {
      GET: async () => {
        const xml = [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
          `  <sitemap><loc>${BASE_URL}/sitemaps/core.xml</loc></sitemap>`,
          '</sitemapindex>',
        ].join('\n');
        return new Response(xml, {
          headers: {
            'Content-Type': 'application/xml; charset=utf-8',
            'Cache-Control': 'public, max-age=300',
          },
        });
      },
    },
  },
});
