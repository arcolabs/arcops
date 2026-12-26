import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseFactsPushFile } from './facts';

const MAIN = resolve(import.meta.dir, '..', 'main.ts');

let tmpDir: string;
let tmpHome: string;
let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
let lastPushBody: unknown = null;

async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(
    [process.execPath, MAIN, ...args, '--api', baseUrl, '--token', 'test-token'],
    {
      env: { ...process.env, HOME: tmpHome, NO_COLOR: '1' },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'arcops-facts-test-'));
  tmpHome = mkdtempSync(join(tmpdir(), 'arcops-facts-home-'));
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/api/sites' && req.method === 'GET') {
        return Response.json({ sites: [{ id: 1, domain: 'example.com' }] });
      }
      if (url.pathname === '/api/sites/1/facts' && req.method === 'GET') {
        return Response.json({
          derived: [
            {
              id: 1,
              slug: 'pricing',
              path: 'facts/pricing',
              title: 'Pricing',
              body_md: '$19/mo',
              source_commit_sha: 'abc123456789',
              stale_after: null,
              is_stale: false,
              version: 1,
              updated_at: '2026-12-08T10:00:00Z',
            },
          ],
          policies: [
            {
              id: 2,
              slug: 'refund-policy',
              path: 'facts/policies/refund-policy',
              title: 'Refund Policy',
              body_md: '14-day refund window.',
              stale_after: '2026-12-01T00:00:00Z',
              is_stale: true,
              version: 1,
              updated_by_email: 'ops@example.com',
              updated_at: '2026-11-01T10:00:00Z',
            },
          ],
          has_stale_policies: true,
        });
      }
      if (url.pathname === '/api/sites/1/facts/push' && req.method === 'POST') {
        lastPushBody = JSON.parse(await req.text());
        return Response.json({
          pushed: 2,
          created: 1,
          updated: 1,
          unchanged: 0,
          fact_sheet: { derived: [], policies: [], has_stale_policies: false },
        });
      }
      return Response.json({ error: { message: 'Not found' } }, { status: 404 });
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server?.stop(true);
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  if (tmpHome) rmSync(tmpHome, { recursive: true, force: true });
});

beforeEach(() => {
  lastPushBody = null;
});

describe('parseFactsPushFile & arcops facts CLI', () => {
  test('parses JSON bundle with facts array and --commit override', () => {
    const file = join(tmpDir, 'facts.json');
    writeFileSync(
      file,
      JSON.stringify({
        source_commit_sha: '1111111',
        facts: [
          { slug: 'pricing', title: 'Pricing Tiers', body_md: 'Starter is $19/mo.' },
          { slug: 'limits', title: 'Rate Limits', body_md: '100 req/s.' },
        ],
      }),
    );

    const parsed = parseFactsPushFile(file, 'abc123def');
    expect(parsed.source_commit_sha).toBe('abc123def');
    expect(parsed.facts).toHaveLength(2);
    expect(parsed.facts[0]?.slug).toBe('pricing');
  });

  test('parses Markdown file deriving slug from filename and title from H1', () => {
    const file = join(tmpDir, 'Refund Policy Notes.md');
    writeFileSync(file, '# Refund Window\n\nRefunds within 14 days.\n');

    const parsed = parseFactsPushFile(file, 'deadbeef');
    expect(parsed.source_commit_sha).toBe('deadbeef');
    expect(parsed.facts).toEqual([
      {
        slug: 'refund-policy-notes',
        title: 'Refund Window',
        body_md: '# Refund Window\n\nRefunds within 14 days.\n',
      },
    ]);

    const bracketMd = join(tmpDir, 'banner.md');
    writeFileSync(bracketMd, '[!NOTE]\nRefunds are processed within 5 business days.\n');
    const parsedBracket = parseFactsPushFile(bracketMd);
    expect(parsedBracket.facts[0]?.slug).toBe('banner');
    expect(parsedBracket.facts[0]?.body_md).toContain('[!NOTE]');
  });

  test('arcops facts show renders derived facts, stale policy warning, and JSON', async () => {
    const textRes = await runCli(['facts', 'show', 'example.com', '--output', 'text']);
    expect(textRes.code).toBe(0);
    expect(textRes.stderr).toContain('stale policy cards');
    expect(textRes.stdout).toContain('pricing');
    expect(textRes.stdout).toContain('abc12345');
    expect(textRes.stdout).toContain('refund-policy');
    expect(textRes.stdout).toContain('STALE');

    const jsonRes = await runCli(['facts', 'show', 'example.com', '--output', 'json']);
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as { has_stale_policies: boolean };
    expect(parsed.has_stale_policies).toBe(true);
  });

  test('arcops facts push sends parsed facts + commit SHA and handles missing --file', async () => {
    const missingRes = await runCli(['facts', 'push', 'example.com']);
    expect(missingRes.code).toBe(2);

    const file = join(tmpDir, 'push-bundle.json');
    writeFileSync(
      file,
      JSON.stringify({
        facts: [
          { slug: 'pricing', title: 'Pricing', body_md: '$19/mo' },
          { slug: 'api', title: 'API', body_md: 'REST + Bearer' },
        ],
      }),
    );

    const pushRes = await runCli([
      'facts', 'push', 'example.com', '--file', file, '--commit', 'cafe1234', '--output', 'json',
    ]);
    expect(pushRes.code).toBe(0);
    expect(lastPushBody).toEqual({
      source_commit_sha: 'cafe1234',
      facts: [
        { slug: 'pricing', title: 'Pricing', body_md: '$19/mo' },
        { slug: 'api', title: 'API', body_md: 'REST + Bearer' },
      ],
    });
    const parsed = JSON.parse(pushRes.stdout) as { pushed: number };
    expect(parsed.pushed).toBe(2);
  });
});
