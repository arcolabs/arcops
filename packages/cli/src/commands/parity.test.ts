import { describe, expect, test } from 'bun:test';
import { dispatch, renderVerbHelp } from '../dispatch';
import { VERBS } from '../verbs/registry';
import { categoryOf } from '../verbs/to-markdown';
import { COMMANDS, DISPATCH_COMMANDS } from './index';

type RecordedReq = {
  method: string;
  url: URL;
  body: unknown;
};

function makeFakeServer(handler: (req: RecordedReq) => Response | Promise<Response>) {
  const recorded: RecordedReq[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      let body: unknown = undefined;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const text = await req.text();
        if (text) body = JSON.parse(text);
      }
      const rec = { method: req.method, url, body };
      recorded.push(rec);
      return handler(rec);
    },
  });
  return {
    base: `http://127.0.0.1:${server.port}`,
    recorded,
    stop: () => server.stop(true),
  };
}

function jsonRes(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function runCli(argv: string[]) {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdoutChunks.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrChunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await dispatch(argv);
    return {
      code,
      stdout: stdoutChunks.join(''),
      stderr: stderrChunks.join(''),
    };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
}

const ADDED_VERBS = [
  'bing:data',
  'bing:doctor',
  'bing:quota',
  'indexnow:doctor',
  'yandex:data',
  'yandex:doctor',
  'yandex:quota',
  'webhook:ls',
  'webhook:show',
  'webhook:create',
  'webhook:update',
  'webhook:delete',
  'webhook:ping',
  'event:ls',
  'event:show',
  'event:deliveries',
  'event:retry',
  'action:ls',
  'billing:status',
  'site:snippet',
  'channel:email:ls',
  'channel:telegram:ls',
] as const;

const BROWSER_ONLY_ABSENT = [
  'bing:properties',
  'bing:link',
  'bing:submit',
  'indexnow:credentials',
  'indexnow:submit',
  'yandex:properties',
  'yandex:link',
  'yandex:recrawl',
  'action:approve',
  'action:reject',
  'site:share:ls',
  'site:share:create',
  'site:share:update',
  'stripe:diagnose',
] as const;

describe('CLI full parity registry & categories', () => {
  test('all 22 API-key-compatible verbs exist in VERBS and COMMANDS', () => {
    for (const id of ADDED_VERBS) {
      expect(VERBS.find((v) => v.id === id), `VERBS missing ${id}`).toBeDefined();
      expect(
        COMMANDS.find((c) => c.path.join(':') === id),
        `COMMANDS missing ${id}`,
      ).toBeDefined();
      expect(categoryOf(VERBS.find((v) => v.id === id)!), `category for ${id}`).not.toBe('Other');
    }
  });

  test('browser-session-only / admin-only endpoints are NOT exposed', () => {
    for (const id of BROWSER_ONLY_ABSENT) {
      expect(VERBS.find((v) => v.id === id), `unexpected verb ${id}`).toBeUndefined();
    }
  });

  test('action:ls help documents that approve/reject is browser-admin-only', () => {
    const cmd = DISPATCH_COMMANDS.find((c) => c.path.join(':') === 'action:ls')!;
    const help = renderVerbHelp(cmd);
    expect(help).toContain('browser-admin-only');
  });

  test('categories map to the expected section names', () => {
    expect(categoryOf(VERBS.find((v) => v.id === 'bing:data')!)).toBe('Search (Bing, IndexNow & Yandex)');
    expect(categoryOf(VERBS.find((v) => v.id === 'indexnow:doctor')!)).toBe('Search (Bing, IndexNow & Yandex)');
    expect(categoryOf(VERBS.find((v) => v.id === 'yandex:quota')!)).toBe('Search (Bing, IndexNow & Yandex)');
    expect(categoryOf(VERBS.find((v) => v.id === 'webhook:create')!)).toBe('Webhooks & events');
    expect(categoryOf(VERBS.find((v) => v.id === 'event:retry')!)).toBe('Webhooks & events');
    expect(categoryOf(VERBS.find((v) => v.id === 'action:ls')!)).toBe('Actions & billing');
    expect(categoryOf(VERBS.find((v) => v.id === 'billing:status')!)).toBe('Actions & billing');
    expect(categoryOf(VERBS.find((v) => v.id === 'site:snippet')!)).toBe('Sites & overview');
    expect(categoryOf(VERBS.find((v) => v.id === 'channel:email:ls')!)).toBe('Channels');
    expect(categoryOf(VERBS.find((v) => v.id === 'channel:telegram:ls')!)).toBe('Channels');
  });
});

describe('Search (Bing, IndexNow & Yandex) handlers', () => {
  test('bing/indexnow/yandex read verbs call expected endpoints and pass date/refresh params', async () => {
    const srv = makeFakeServer((req) => {
      if (req.url.pathname === '/api/sites') {
        return jsonRes({ sites: [{ id: 42, domain: 'acme.com', name: 'Acme' }] });
      }
      if (req.url.pathname === '/api/sites/42/bing/data') return jsonRes({ queries: [] });
      if (req.url.pathname === '/api/sites/42/bing/doctor') return jsonRes({ provider: 'bing', site_id: 42, status: 'ready', health: { status: 'healthy' } });
      if (req.url.pathname === '/api/sites/42/bing/quota') return jsonRes({ dailyQuota: 100, monthlyQuota: 1000, checkedAt: '2026-12-26T00:00:00Z' });
      if (req.url.pathname === '/api/sites/42/indexnow/doctor') return jsonRes({ provider: 'indexnow', site_id: 42, status: 'ready', health: { status: 'healthy' } });
      if (req.url.pathname === '/api/sites/42/yandex/data') return jsonRes({ queries: [] });
      if (req.url.pathname === '/api/sites/42/yandex/doctor') return jsonRes({ provider: 'yandex', site_id: 42, status: 'ready', health: { status: 'healthy' } });
      if (req.url.pathname === '/api/sites/42/yandex/quota') return jsonRes({ daily_quota: 50, quota_remainder: 42, checkedAt: '2026-12-26T00:00:00Z' });
      return jsonRes({ error: 'unexpected' }, 404);
    });
    const baseFlags = ['--api', srv.base, '--token', 'test_tok', '--output', 'json'];
    try {
      expect((await runCli(['bing', 'data', 'acme.com', '--days', '7', ...baseFlags])).code).toBe(0);
      expect((await runCli(['bing', 'doctor', 'acme.com', ...baseFlags])).code).toBe(0);
      expect((await runCli(['bing', 'quota', 'acme.com', ...baseFlags])).code).toBe(0);
      expect((await runCli(['indexnow', 'doctor', 'acme.com', ...baseFlags])).code).toBe(0);
      expect((await runCli(['yandex', 'data', 'acme.com', '--from', '2026-12-01', '--to', '2026-12-10', '--refresh', ...baseFlags])).code).toBe(0);
      expect((await runCli(['yandex', 'doctor', 'acme.com', ...baseFlags])).code).toBe(0);
      expect((await runCli(['yandex', 'quota', 'acme.com', ...baseFlags])).code).toBe(0);

      const bingDataReq = srv.recorded.find((r) => r.url.pathname === '/api/sites/42/bing/data')!;
      expect(bingDataReq.url.searchParams.get('days')).toBe('7');
      const yandexDataReq = srv.recorded.find((r) => r.url.pathname === '/api/sites/42/yandex/data')!;
      expect(yandexDataReq.url.searchParams.get('from')).toBe('2026-12-01');
      expect(yandexDataReq.url.searchParams.get('to')).toBe('2026-12-10');
      expect(yandexDataReq.url.searchParams.get('refresh')).toBe('1');
    } finally {
      srv.stop();
    }
  });

  test('rejects partial --from without --to', async () => {
    const res = await runCli(['bing', 'data', '42', '--from', '2026-12-01', '--api', 'http://127.0.0.1:9', '--token', 'tok', '--output', 'json']);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('both --from and --to');
  });
});

describe('Webhooks & events handlers', () => {
  test('webhook CRUD + ping map to exact HTTP methods, paths, and payloads', async () => {
    const srv = makeFakeServer((req) => {
      if (req.url.pathname === '/api/webhook-endpoints' && req.method === 'GET') {
        return jsonRes({ endpoints: [{ id: 'we_1', transport: 'webhook', name: 'Ops', enabled_events: ['*'], site_filter: null, status: 'active', consecutive_failures: 0, url_host: 'example.com', created_at: '2026-12-26T00:00:00Z', updated_at: '2026-12-26T00:00:00Z' }] });
      }
      if (req.url.pathname === '/api/webhook-endpoints' && req.method === 'POST') {
        return jsonRes({ endpoint: { id: 'we_new', transport: 'webhook', name: 'Ops', enabled_events: ['inbox.*', 'revenue.paid'], site_filter: [1, 2], status: 'active', consecutive_failures: 0, url_host: 'example.com', created_at: '2026-12-26T00:00:00Z', updated_at: '2026-12-26T00:00:00Z' }, secret: 'whsec_once' }, 201);
      }
      if (req.url.pathname === '/api/webhook-endpoints/we_1' && req.method === 'GET') {
        return jsonRes({ endpoint: { id: 'we_1', transport: 'webhook', name: 'Ops', enabled_events: ['*'], site_filter: null, status: 'active', consecutive_failures: 0, url_host: 'example.com', created_at: '2026-12-26T00:00:00Z', updated_at: '2026-12-26T00:00:00Z' } });
      }
      if (req.url.pathname === '/api/webhook-endpoints/we_1' && req.method === 'PATCH') {
        return jsonRes({ endpoint: { id: 'we_1', transport: 'webhook', name: 'Ops', enabled_events: ['*'], site_filter: null, status: 'active', consecutive_failures: 0, url_host: 'example.com', created_at: '2026-12-26T00:00:00Z', updated_at: '2026-12-26T00:00:00Z' }, secret: 'whsec_rot' });
      }
      if (req.url.pathname === '/api/webhook-endpoints/we_1' && req.method === 'DELETE') {
        return jsonRes({ deleted: true, id: 'we_1' });
      }
      if (req.url.pathname === '/api/webhook-endpoints/we_1/test' && req.method === 'POST') {
        return jsonRes({ event_id: 'evt_ping', outcome: 'delivered', delivery: { id: 9, endpoint_id: 'we_1', transport: 'webhook', status: 'succeeded', attempt_count: 1, last_http_status: 200, last_error: null, delivered_at: '2026-12-26T00:00:00Z', created_at: '2026-12-26T00:00:00Z' } });
      }
      return jsonRes({ error: 'unexpected' }, 404);
    });
    const baseFlags = ['--api', srv.base, '--token', 'test_tok', '--output', 'json'];
    try {
      expect((await runCli(['webhook', 'ls', ...baseFlags])).code).toBe(0);
      expect((await runCli(['webhook', 'show', 'we_1', ...baseFlags])).code).toBe(0);
      const created = await runCli([
        'webhook', 'create',
        '--name', 'Ops',
        '--url', 'https://example.com/hook',
        '--events', 'inbox.*',
        '--events', 'revenue.paid',
        '--site-filter', '1,2',
        ...baseFlags,
      ]);
      expect(created.code).toBe(0);
      expect(JSON.parse(created.stdout).secret).toBe('whsec_once');
      const post = srv.recorded.find((r) => r.method === 'POST' && r.url.pathname === '/api/webhook-endpoints')!;
      expect(post.body).toEqual({
        name: 'Ops',
        url: 'https://example.com/hook',
        enabled_events: ['inbox.*', 'revenue.paid'],
        site_filter: [1, 2],
      });

      const updated = await runCli(['webhook', 'update', 'we_1', '--status', 'active', '--rotate-secret', ...baseFlags]);
      expect(updated.code).toBe(0);
      expect(JSON.parse(updated.stdout).secret).toBe('whsec_rot');
      const patch = srv.recorded.find((r) => r.method === 'PATCH')!;
      expect(patch.body).toEqual({ status: 'active', rotate_secret: true });

      const ping = await runCli(['webhook', 'ping', 'we_1', ...baseFlags]);
      expect(ping.code).toBe(0);
      expect(JSON.parse(ping.stdout).event_id).toBe('evt_ping');

      const del = await runCli(['webhook', 'delete', 'we_1', '--yes', ...baseFlags]);
      expect(del.code).toBe(0);
      expect(JSON.parse(del.stdout)).toEqual({ deleted: true, id: 'we_1' });
    } finally {
      srv.stop();
    }
  });

  test('event ls, show, deliveries, and retry call exact endpoints', async () => {
    const srv = makeFakeServer((req) => {
      if (req.url.pathname === '/api/events') {
        return jsonRes({ events: [{ id: 'evt_1', type: 'inbox.message.received', site_id: 7, created_at: '2026-12-26T00:00:00Z' }], next_cursor: '10' });
      }
      if (req.url.pathname === '/api/events/evt_1') {
        return jsonRes({ event: { id: 'evt_1', type: 'inbox.message.received', created_at: '2026-12-26T00:00:00Z', site: { id: 7, domain: 'acme.com' }, data: {} }, deliveries: [] });
      }
      if (req.url.pathname === '/api/webhook-endpoints/we_1/deliveries') {
        return jsonRes({ deliveries: [], next_cursor: null });
      }
      if (req.url.pathname === '/api/event-deliveries/42/replay' && req.method === 'POST') {
        return jsonRes({ delivery: { id: 42, endpoint_id: 'we_1', transport: 'webhook', status: 'pending', attempt_count: 1, last_http_status: 500, last_error: null, delivered_at: null, created_at: '2026-12-26T00:00:00Z' } });
      }
      return jsonRes({ error: 'unexpected' }, 404);
    });
    const baseFlags = ['--api', srv.base, '--token', 'test_tok', '--output', 'json'];
    try {
      expect((await runCli(['event', 'ls', '--type', 'inbox.message.received', '--site', '7', '--limit', '10', ...baseFlags])).code).toBe(0);
      const evLsReq = srv.recorded.find((r) => r.url.pathname === '/api/events')!;
      expect(evLsReq.url.searchParams.get('type')).toBe('inbox.message.received');
      expect(evLsReq.url.searchParams.get('site')).toBe('7');
      expect(evLsReq.url.searchParams.get('limit')).toBe('10');

      expect((await runCli(['event', 'show', 'evt_1', ...baseFlags])).code).toBe(0);
      expect((await runCli(['event', 'deliveries', 'we_1', '--status', 'failed', ...baseFlags])).code).toBe(0);
      expect((await runCli(['event', 'retry', '42', ...baseFlags])).code).toBe(0);

      const badRetry = await runCli(['event', 'retry', 'not-a-number', ...baseFlags]);
      expect(badRetry.code).toBe(2);
    } finally {
      srv.stop();
    }
  });
});

describe('Actions, billing, snippet, and channels handlers', () => {
  test('action:ls, billing:status, site:snippet, channel:email:ls, channel:telegram:ls', async () => {
    const srv = makeFakeServer((req) => {
      if (req.url.pathname === '/api/sites') {
        return jsonRes({ sites: [{ id: 12, domain: 'acme.com', name: 'Acme' }] });
      }
      if (req.url.pathname === '/api/actions') {
        return jsonRes({ actions: [{ id: 1, siteId: 12, actionType: 'apply_context_update', approvalState: 'required' }] });
      }
      if (req.url.pathname === '/api/billing/workspace') {
        return jsonRes({ access: { source: 'subscription', plan_tier: 'starter' }, subscription: { status: 'active' } });
      }
      if (req.url.pathname === '/api/sites/12/snippet') {
        return jsonRes({ site: { id: 12, domain: 'acme.com' }, trackingSnippet: '<script></script>', stripeSnippet: '// stripe' });
      }
      if (req.url.pathname === '/api/sites/12/email/channels') {
        return jsonRes({ channels: [{ direction: 'inbound', provider: 'cloudflare', status: 'active' }], effective_routing: {} });
      }
      if (req.url.pathname === '/api/sites/12/telegram/bots') {
        return jsonRes({ bots: [{ id: 3, bot_username: 'acme_bot', status: 'active', ingest_mode: 'webhook', has_token: true }] });
      }
      return jsonRes({ error: 'unexpected' }, 404);
    });
    const baseFlags = ['--api', srv.base, '--token', 'test_tok', '--output', 'json'];
    try {
      const act = await runCli(['action', 'ls', '--site', '12', ...baseFlags]);
      expect(act.code).toBe(0);
      const actReq = srv.recorded.find((r) => r.url.pathname === '/api/actions')!;
      expect(actReq.url.searchParams.get('status')).toBe('required');
      expect(actReq.url.searchParams.get('siteId')).toBe('12');

      const bill = await runCli(['billing', 'status', ...baseFlags]);
      expect(bill.code).toBe(0);
      expect(JSON.parse(bill.stdout).access.plan_tier).toBe('starter');

      const snip = await runCli(['site', 'snippet', 'acme.com', ...baseFlags]);
      expect(snip.code).toBe(0);
      expect(JSON.parse(snip.stdout).trackingSnippet).toBe('<script></script>');

      const em = await runCli(['channel', 'email', 'ls', 'acme.com', ...baseFlags]);
      expect(em.code).toBe(0);
      expect(JSON.parse(em.stdout).channels[0].provider).toBe('cloudflare');

      const tg = await runCli(['channel', 'telegram', 'ls', 'acme.com', ...baseFlags]);
      expect(tg.code).toBe(0);
      expect(JSON.parse(tg.stdout).bots[0].bot_username).toBe('acme_bot');
    } finally {
      srv.stop();
    }
  });
});
