// inbox spam / block / unblock / blocklist. Pins:
//   1. `inbox spam` POSTs .../threads/<id>/spam and points at the undo verb;
//   2. `inbox block` sends {action, pattern, markExistingSpam}, with
//      --keep-existing flipping markExistingSpam to false;
//   3. `inbox unblock` sends {action:'unblock', pattern};
//   4. `inbox blocklist` GETs the list (json shape { blocklist });
//   5. a non-admin key's 403 workspace_admin_required exits 1 with an
//      actionable message and keeps the server code in the JSON envelope.

import { describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';

type Route = (req: Request, url: URL, body: unknown) => Response | undefined;

function mockServer(routes: Route[]): { base: string; stop: () => Promise<void> } {
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const text = req.method === 'GET' ? '' : await req.text();
      const body = text ? JSON.parse(text) : undefined;
      for (const r of routes) {
        const res = r(req, url, body);
        if (res) return res;
      }
      return new Response('not found', { status: 404 });
    },
  });
  return { base: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const MAIN = resolve(import.meta.dir, '..', 'main.ts');

async function runCli(args: string[]): Promise<{ code: number; stderr: string; stdout: string }> {
  const proc = Bun.spawn([process.execPath, MAIN, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, ARCOPS_TIMEOUT_MS: '5000', NO_COLOR: '1' },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

const SITE = { id: 6, domain: 'partner.example.com', name: 'ExampleApp' };
const sitesRoute: Route = (req, url) =>
  req.method === 'GET' && (url.pathname === '/api/sites' || url.pathname === '/api/sites/6')
    ? json(url.pathname === '/api/sites' ? { sites: [SITE] } : { site: SITE })
    : undefined;

describe('inbox spam', () => {
  test('POSTs the spam route and points at the undo verb', async () => {
    const calls: string[] = [];
    const { base, stop } = mockServer([
      sitesRoute,
      (req, url) => {
        if (req.method !== 'POST') return undefined;
        calls.push(url.pathname);
        return url.pathname === '/api/sites/6/inbox/threads/1508/spam' ? json({ ok: true }) : undefined;
      },
    ]);
    const res = await runCli(['inbox', 'spam', 'partner.example.com', '1508', '--api', base, '--token', 'dummy']);
    await stop();
    expect(res.code).toBe(0);
    expect(calls).toEqual(['/api/sites/6/inbox/threads/1508/spam']);
    expect(res.stderr).toContain('marked as spam');
    expect(res.stderr).toContain('inbox unarchive partner.example.com 1508');
  });

  test('a missing thread exits non-zero with the server code', async () => {
    const { base, stop } = mockServer([
      sitesRoute,
      (req) => req.method === 'POST'
        ? json({ error: { code: 'thread_not_found', message: 'Thread 999 not found.' } }, 404)
        : undefined,
    ]);
    const res = await runCli(['inbox', 'spam', 'partner.example.com', '999', '--api', base, '--token', 'dummy', '--output', 'json']);
    await stop();
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stderr.trim().split('\n').pop()!).error.code).toBe('thread_not_found');
  });
});

describe('inbox block / unblock / blocklist', () => {
  function blocklistServer(bodies: unknown[], status = 200) {
    return mockServer([
      sitesRoute,
      (req, url, body) => {
        if (url.pathname !== '/api/sites/6/inbox/blocklist') return undefined;
        if (req.method === 'GET') return json({ blocklist: ['@evil.example'] });
        bodies.push(body);
        if (status === 403) {
          return json({ error: { code: 'workspace_admin_required', message: 'Workspace owner or admin access is required.' } }, 403);
        }
        return json({ blocklist: ['@evil.example'], markedSpamCount: 2 });
      },
    ]);
  }

  test('block marks existing threads spam by default', async () => {
    const bodies: unknown[] = [];
    const { base, stop } = blocklistServer(bodies);
    const res = await runCli(['inbox', 'block', 'partner.example.com', '@evil.example', '--api', base, '--token', 'dummy', '--output', 'json']);
    await stop();
    expect(res.code).toBe(0);
    expect(bodies).toEqual([{ action: 'block', pattern: '@evil.example', markExistingSpam: true }]);
    expect(JSON.parse(res.stdout)).toEqual({ blocklist: ['@evil.example'], markedSpamCount: 2 });
  });

  test('--keep-existing sends markExistingSpam=false', async () => {
    const bodies: unknown[] = [];
    const { base, stop } = blocklistServer(bodies);
    const res = await runCli(['inbox', 'block', 'partner.example.com', 'a@evil.example', '--keep-existing', '--api', base, '--token', 'dummy']);
    await stop();
    expect(res.code).toBe(0);
    expect(bodies).toEqual([{ action: 'block', pattern: 'a@evil.example', markExistingSpam: false }]);
  });

  test('--keep-existing=<any value> still keeps existing threads', async () => {
    const bodies: unknown[] = [];
    const { base, stop } = blocklistServer(bodies);
    const res = await runCli(['inbox', 'block', 'partner.example.com', '@evil.example', '--keep-existing=TRUE', '--api', base, '--token', 'dummy']);
    await stop();
    expect(res.code).toBe(0);
    expect(bodies).toEqual([{ action: 'block', pattern: '@evil.example', markExistingSpam: false }]);
  });

  test('a flag that swallows the pattern exits 2 without calling the server', async () => {
    const bodies: unknown[] = [];
    const { base, stop } = blocklistServer(bodies);
    const res = await runCli(['inbox', 'block', 'partner.example.com', '--keep-existing', '@evil.example', '--api', base, '--token', 'dummy']);
    await stop();
    expect(res.code).toBe(2);
    expect(bodies).toEqual([]);
  });

  test('unblock sends action=unblock', async () => {
    const bodies: unknown[] = [];
    const { base, stop } = blocklistServer(bodies);
    const res = await runCli(['inbox', 'unblock', 'partner.example.com', '@evil.example', '--api', base, '--token', 'dummy']);
    await stop();
    expect(res.code).toBe(0);
    expect(bodies).toEqual([{ action: 'unblock', pattern: '@evil.example' }]);
  });

  test('blocklist prints { blocklist } as json', async () => {
    const { base, stop } = blocklistServer([]);
    const res = await runCli(['inbox', 'blocklist', 'partner.example.com', '--api', base, '--token', 'dummy', '--output', 'json']);
    await stop();
    expect(res.code).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual({ blocklist: ['@evil.example'] });
  });

  test('non-admin key: workspace_admin_required surfaces clearly (text + json)', async () => {
    const { base, stop } = blocklistServer([], 403);
    const text = await runCli(['inbox', 'block', 'partner.example.com', '@evil.example', '--api', base, '--token', 'dummy', '--output', 'text']);
    const jsonRes = await runCli(['inbox', 'unblock', 'partner.example.com', '@evil.example', '--api', base, '--token', 'dummy', '--output', 'json']);
    await stop();
    expect(text.code).toBe(1);
    expect(text.stderr).toContain('inbox block needs an identified workspace owner/admin');
    expect(text.stderr).toContain('Org-scoped API keys are always refused');
    expect(text.stderr).toContain('arcops inbox spam');
    expect(jsonRes.code).toBe(1);
    const err = JSON.parse(jsonRes.stderr.trim().split('\n').pop()!).error;
    expect(err.code).toBe('workspace_admin_required');
    expect(err.status).toBe(403);
    expect(err.message).toContain('inbox unblock needs an identified workspace owner/admin');
  });

  test('missing pattern exits 2', async () => {
    const res = await runCli(['inbox', 'block', 'partner.example.com', '--api', 'http://127.0.0.1:9', '--token', 'dummy']);
    expect(res.code).toBe(2);
  });
});
