import { describe, expect, test } from 'bun:test';

import { retiredRouteResponse } from './retired-routes';

describe('retiredRouteResponse', () => {
  const retiredPaths = [
    '/compare/arcops-vs-ahrefs',
    '/tools/robots-txt-sitemap-generator',
    '/tools/json-ld-schema-generator',
    '/integrations/gsc',
    '/models/gpt-4',
    '/playbook/seo',
    '/zero-click',
  ];

  for (const path of retiredPaths) {
    test(`returns 410 Gone for GET and HEAD ${path}`, async () => {
      const getRes = retiredRouteResponse(new Request(`https://arcops.cc${path}`));
      expect(getRes).not.toBeNull();
      expect(getRes?.status).toBe(410);
      expect(getRes?.headers.get('X-Robots-Tag')).toBe('noindex');
      expect(await getRes?.text()).toBe('Gone');

      const headRes = retiredRouteResponse(
        new Request(`https://arcops.cc${path}`, { method: 'HEAD' }),
      );
      expect(headRes).not.toBeNull();
      expect(headRes?.status).toBe(410);
      expect(headRes?.headers.get('X-Robots-Tag')).toBe('noindex');
      expect(await headRes?.text()).toBe('');
    });
  }

  test('ignores live routes and non-GET/HEAD requests', () => {
    const livePaths = [
      '/',
      '/pricing',
      '/mcp',
      '/docs',
      '/docs/integrations',
      '/api/sites',
      '/login',
    ];
    for (const path of livePaths) {
      expect(retiredRouteResponse(new Request(`https://arcops.cc${path}`))).toBeNull();
    }

    expect(
      retiredRouteResponse(new Request('https://arcops.cc/tools/foo', { method: 'POST' })),
    ).toBeNull();
  });
});
