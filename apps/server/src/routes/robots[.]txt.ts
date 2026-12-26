import { createFileRoute } from '@tanstack/react-router';

export const Route = createFileRoute('/robots.txt')({
  server: {
    handlers: {
      GET: async () =>
        new Response(
          [
            'User-agent: *',
            'Allow: /',
            'Disallow: /api/',
            'Disallow: /w/',
            'Disallow: /s/',
            'Disallow: /settings',
            'Disallow: /sites',
            'Disallow: /login',
            'Disallow: /onboarding',
            'Sitemap: https://arcops.cc/sitemap.xml',
          ].join('\n'),
          { headers: { 'Content-Type': 'text/plain; charset=utf-8' } },
        ),
    },
  },
});
