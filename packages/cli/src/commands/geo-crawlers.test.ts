import { describe, expect, test } from 'bun:test';
import { createServer } from 'node:http';
import { crawlers, crawlersProbe } from './geo';
import { VERBS } from '../verbs/registry';

async function withMockServer(
  fn: (baseUrl: string, requests: Array<{ method: string; url: string }>) => Promise<void>,
) {
  const requests: Array<{ method: string; url: string }> = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method ?? '', url: req.url ?? '' });
    res.setHeader('content-type', 'application/json');
    if (req.url?.startsWith('/api/sites') && !req.url.includes('/geo/')) {
      res.end(JSON.stringify({ sites: [{ id: 6, domain: 'example.com' }] }));
      return;
    }
    res.end(JSON.stringify({ site_domain: 'example.com', readiness: null, bots: [] }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  try {
    await fn(`http://127.0.0.1:${addr.port}`, requests);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe('geo crawlers & probe verb split', () => {
  test('registry separates GET geo:crawlers from POST geo:crawlers:probe', () => {
    const readVerb = VERBS.find((v) => v.id === 'geo:crawlers');
    const probeVerb = VERBS.find((v) => v.id === 'geo:crawlers:probe');
    expect(readVerb?.scope).toBe('read');
    expect(readVerb?.http?.method).toBe('GET');
    expect(probeVerb?.scope).toBe('write');
    expect(probeVerb?.http?.method).toBe('POST');
  });

  test('telemetry uses GET, probe subcommand uses POST, legacy --live-probe delegates to POST', async () => {
    await withMockServer(async (api, requests) => {
      const base = { site: '6', api, token: 'ts_test', output: 'json' };
      await crawlers({ ...base, days: '7' });
      await crawlersProbe({ ...base, days: '7' });
      await crawlers({ ...base, days: '7', 'live-probe': 'true' });

      const geoReqs = requests.filter((r) => r.url.includes('/geo/crawlers'));
      expect(geoReqs).toEqual([
        { method: 'GET', url: '/api/sites/6/geo/crawlers?days=7' },
        { method: 'POST', url: '/api/sites/6/geo/crawlers?days=7' },
        { method: 'POST', url: '/api/sites/6/geo/crawlers?days=7' },
      ]);
    });
  });
});
