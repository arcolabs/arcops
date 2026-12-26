import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { COMMANDS, DISPATCH_COMMANDS } from './index';
import { VERBS } from '../verbs/registry';

const MAIN = resolve(import.meta.dir, '..', 'main.ts');

let tmpHome: string;
let tmpWork: string;
let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
let requests: Array<{
  method: string;
  pathname: string;
  auth: string | null;
  body: unknown;
}> = [];

async function runCli(
  args: string[],
  opts: { cwd?: string; env?: Record<string, string | undefined>; withToken?: boolean } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const fullArgs = opts.withToken === false
    ? args
    : [...args, '--api', baseUrl, '--token', 'test-token'];
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HOME: tmpHome,
    NO_COLOR: '1',
    ARCOPS_TIMEOUT_MS: '5000',
  };
  delete env.ARCOPS_WORKSPACE;
  if (opts.env) {
    for (const [k, v] of Object.entries(opts.env)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }
  const proc = Bun.spawn([process.execPath, MAIN, ...fullArgs], {
    cwd: opts.cwd ?? tmpWork,
    env,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

beforeAll(() => {
  tmpHome = mkdtempSync(join(tmpdir(), 'arcops-authplace-home-'));
  tmpWork = mkdtempSync(join(tmpdir(), 'arcops-authplace-work-'));
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const rawBody = req.method === 'GET' ? '' : await req.text();
      const body = rawBody ? JSON.parse(rawBody) : undefined;
      requests.push({
        method: req.method,
        pathname: url.pathname,
        auth: req.headers.get('authorization'),
        body,
      });

      if (url.pathname === '/api/sites' && req.method === 'GET') {
        if (req.headers.get('authorization') === 'Bearer tok_no_org') {
          return Response.json({
            sites: [{ id: 6, domain: 'acme.com', name: 'Acme' }],
          });
        }
        return Response.json({
          org: 'microsaas-org',
          sites: [{ id: 6, domain: 'acme.com', name: 'Acme' }],
        });
      }

      if (url.pathname === '/api/sites/6/submissions' && req.method === 'GET') {
        if (req.headers.get('authorization') === 'Bearer tok_fail_submissions') {
          return Response.json({ error: { code: 'unauthorized', message: 'Invalid token' } }, { status: 401 });
        }
        return Response.json({
          submissions: [],
        });
      }

      if (url.pathname === '/api/sites/6/authority/placements' && req.method === 'GET') {
        return Response.json({
          siteDomain: 'acme.com',
          placements: [
            {
              id: 1,
              placementKey: 'directory:saashub.com',
              kind: 'directory',
              sourceDomain: 'saashub.com',
              title: 'SaaSHub',
              listingUrl: 'https://www.saashub.com/acme',
              status: 'live',
              linkRel: 'dofollow',
              referralSessions28d: 14,
              costCents: 0,
              indexedInSnapshot: true,
              conversions28d: 2,
              revenueCents28d: 5800,
              lastVerifyStatus: 'verified',
              lastVerifyHttpCode: 200,
              followUpAt: null,
            },
            {
              id: 2,
              placementKey: 'directory:betalist.com',
              kind: 'directory',
              sourceDomain: 'betalist.com',
              title: 'BetaList',
              listingUrl: 'https://betalist.com/startups/acme',
              status: 'needs_verification',
              linkRel: 'unknown',
              referralSessions28d: 3,
              followUpAt: '2026-12-30T00:00:00Z',
            },
          ],
          unclaimedChannels: [
            {
              kind: 'registry',
              sourceDomain: 'pkg.go.dev',
              name: 'Go Package Registry (pkg.go.dev)',
              submissionUrl: 'https://pkg.go.dev',
              category: 'Registry',
              expectedLinkRel: 'dofollow',
            },
          ],
          summary: {
            total: 2,
            live: 1,
            dofollowLive: 1,
            submitted: 0,
            lost: 0,
            rejected: 0,
            unclaimed: 1,
            referralSessions28d: 17,
          },
        });
      }

      if (url.pathname === '/api/sites/6/authority/placements' && req.method === 'POST') {
        const b = (body ?? {}) as { action?: string; retirePlacementKeys?: string[]; placements?: unknown[] };
        return Response.json({
          siteDomain: 'acme.com',
          upsertedCount: Array.isArray(b.placements) ? b.placements.length : 0,
          retiredCount: Array.isArray(b.retirePlacementKeys) ? b.retirePlacementKeys.length : 0,
          verification: b.action === 'verify_live' || (body as { verifyLive?: boolean })?.verifyLive
            ? { checkedCount: 1, verifiedCount: 1, liveCount: 1 }
            : undefined,
          placements: [
            {
              id: 1,
              placementKey: 'directory:saashub.com',
              kind: 'directory',
              sourceDomain: 'saashub.com',
              title: 'SaaSHub',
              listingUrl: 'https://www.saashub.com/acme',
              status: 'live',
              linkRel: 'dofollow',
              referralSessions28d: 14,
            },
          ],
          unclaimedChannels: [],
          summary: { total: 1, live: 1, dofollowLive: 1, unclaimed: 0 },
        });
      }

      return Response.json({ error: { code: 'not_found', message: `Unhandled ${req.method} ${url.pathname}` } }, { status: 404 });
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server?.stop(true);
  if (tmpHome) rmSync(tmpHome, { recursive: true, force: true });
  if (tmpWork) rmSync(tmpWork, { recursive: true, force: true });
});

beforeEach(() => {
  requests = [];
});

describe('multi-workspace auth commands', () => {
  test('auth login --workspace writes mode-0600 slot and auth status prints workspace/source/org', async () => {
    const loginRes = await runCli(
      ['auth', 'login', '--workspace', 'microsaas', '--token', 'tok_slot_1', '--api', baseUrl],
      { withToken: false },
    );
    expect(loginRes.code, loginRes.stderr).toBe(0);
    expect(loginRes.stderr).toContain('workspace: microsaas');

    const slotPath = join(tmpHome, '.arcops', 'credentials.microsaas.json');
    expect(statSync(slotPath).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(readFileSync(slotPath, 'utf8'));
    expect(saved.token).toBe('tok_slot_1');
    expect(saved.workspace).toBe('microsaas');

    const statusFlag = await runCli(
      ['auth', 'status', '--workspace', 'microsaas', '--output', 'json'],
      { withToken: false },
    );
    expect(statusFlag.code, statusFlag.stderr).toBe(0);
    expect(JSON.parse(statusFlag.stdout)).toEqual({
      authenticated: true,
      api: baseUrl,
      workspace: 'microsaas',
      workspace_source: 'flag',
      org: 'microsaas-org',
      site_count: 1,
    });

    // Env precedence
    const statusEnv = await runCli(
      ['auth', 'status', '--output', 'json'],
      { withToken: false, env: { ARCOPS_WORKSPACE: 'microsaas' } },
    );
    expect(statusEnv.code, statusEnv.stderr).toBe(0);
    expect(JSON.parse(statusEnv.stdout).workspace_source).toBe('env');

    // Repo-local .arcops.json precedence (walk up from nested dir)
    const nested = join(tmpWork, 'packages', 'app');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(tmpWork, '.arcops.json'), JSON.stringify({ workspace: 'microsaas', site: 6 }));
    const statusRepo = await runCli(
      ['auth', 'status', '--output', 'json'],
      { withToken: false, cwd: nested },
    );
    expect(statusRepo.code, statusRepo.stderr).toBe(0);
    const repoJson = JSON.parse(statusRepo.stdout);
    expect(repoJson.workspace).toBe('microsaas');
    expect(repoJson.workspace_source).toBe('repo_config');
    expect(repoJson.repo_config_path).toBe(join(tmpWork, '.arcops.json'));
  });

  test('missing or invalid --workspace fails closed with exit code 2', async () => {
    const missing = await runCli(
      ['--workspace', 'nonexistent_slot_xyz', 'authority', 'placement', 'ls', '6'],
      { withToken: false },
    );
    expect(missing.code).toBe(2);
    expect(missing.stdout).toBe('');
    expect(JSON.parse(missing.stderr).error.code).toBe('workspace_not_found');
    expect(requests).toHaveLength(0);

    const invalid = await runCli(
      ['--workspace', '../evil', 'auth', 'status'],
      { withToken: false },
    );
    expect(invalid.code).toBe(2);
    expect(invalid.stdout).toBe('');
    expect(JSON.parse(invalid.stderr).error.code).toBe('invalid_workspace');
    expect(requests).toHaveLength(0);
  });

  test('non-authority remote commands fail closed on missing --workspace even when default credentials.json exists', async () => {
    const credsDir = join(tmpHome, '.arcops');
    mkdirSync(credsDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(credsDir, 'credentials.json'),
      JSON.stringify({ token: 'tok_default_should_not_be_used', api: baseUrl }),
      { mode: 0o600 },
    );

    // Every handler that passes token: a.token in index.ts must also pass workspace: a.workspace
    const indexSrc = readFileSync(resolve(import.meta.dir, 'index.ts'), 'utf8');
    const missingForward = indexSrc
      .split('\n')
      .filter((line) => line.includes('token: a.token') && !line.includes('workspace: a.workspace'));
    expect(missingForward, `handlers dropping workspace: ${missingForward.join('\n')}`).toEqual([]);

    for (const cmd of [
      ['overview'],
      ['directory', 'ls'],
      ['site', 'profile', '6'],
      ['revenue', '6'],
      ['traffic', '6'],
      ['campaign', 'ls', '6'],
      ['funnel', 'ls', '6'],
      ['gsc', 'query', '6'],
      ['customer', 'ls', '6'],
      ['attribution', 'diag', '6'],
      ['audit', 'ls', '6'],
      ['invite', 'ls'],
      ['org', 'ls'],
      ['daemon', '--once'],
    ]) {
      requests = [];
      const res = await runCli(['--workspace', 'nonexistent_slot_xyz', ...cmd], { withToken: false });
      expect(res.code, `cmd=${cmd.join(' ')} stderr=${res.stderr}`).toBe(2);
      expect(res.stdout).toBe('');
      expect(JSON.parse(res.stderr).error.code).toBe('workspace_not_found');
      expect(requests, `cmd=${cmd.join(' ')} leaked request`).toHaveLength(0);
    }

    rmSync(join(credsDir, 'credentials.json'), { force: true });
  });
});

describe('authority placement verbs', () => {
  test('registers all 4 authority placement verbs in VERBS, COMMANDS, and DISPATCH_COMMANDS', () => {
    for (const id of [
      'authority:placement:ls',
      'authority:placement:upsert',
      'authority:placement:verify',
      'authority:placement:retire',
    ]) {
      expect(VERBS.some((v) => v.id === id), `VERBS missing ${id}`).toBe(true);
      expect(COMMANDS.some((c) => c.path.join(':') === id), `COMMANDS missing ${id}`).toBe(true);
      expect(DISPATCH_COMMANDS.some((c) => c.path.join(':') === id), `DISPATCH missing ${id}`).toBe(true);
    }
  });

  test('ls filters by status (including unclaimed), validates --status, and prints table/json', async () => {
    const bad = await runCli(['authority', 'placement', 'ls', '6', '--status', 'bogus']);
    expect(bad.code).toBe(2);
    expect(requests).toHaveLength(0);

    const liveJson = await runCli(['authority', 'placement', 'ls', 'acme.com', '--status', 'live', '--output', 'json']);
    expect(liveJson.code, liveJson.stderr).toBe(0);
    const parsedLive = JSON.parse(liveJson.stdout);
    expect(parsedLive.placements).toHaveLength(1);
    expect(parsedLive.placements[0].sourceDomain).toBe('saashub.com');

    const unclaimed = await runCli(['authority', 'placement', 'ls', '6', '--status', 'unclaimed', '--output', 'table']);
    expect(unclaimed.code, unclaimed.stderr).toBe(0);
    expect(unclaimed.stdout).toContain('pkg.go.dev');
    expect(unclaimed.stderr).toContain('Unclaimed authority channels');

    const allTable = await runCli(['authority', 'placement', 'ls', '6', '--output', 'table']);
    expect(allTable.code, allTable.stderr).toBe(0);
    expect(allTable.stdout).toContain('saashub.com');
    expect(allTable.stdout).toContain('$58.00');
    expect(allTable.stdout).toContain('betalist.com');
    expect(allTable.stdout).toContain('needs_verification');
  });

  test('upsert omits v2 optional fields when not passed, and forwards them when passed', async () => {
    const basic = await runCli([
      'authority', 'placement', 'upsert', '6',
      '--kind', 'directory',
      '--domain', 'saashub.com',
      '--title', 'SaaSHub',
      '--listing-url', 'https://www.saashub.com/acme',
      '--output', 'json',
    ]);
    expect(basic.code, basic.stderr).toBe(0);
    expect(requests[1]?.body).toEqual({
      placements: [
        {
          kind: 'directory',
          sourceDomain: 'saashub.com',
          title: 'SaaSHub',
          listingUrl: 'https://www.saashub.com/acme',
        },
      ],
    });

    requests = [];
    const full = await runCli([
      'authority', 'placement', 'upsert', '6',
      '--kind', 'directory',
      '--domain', 'betalist.com',
      '--title', 'BetaList',
      '--target-url', 'https://acme.com/',
      '--target-url', 'https://acme.com/pricing',
      '--status', 'needs_verification',
      '--link-rel', 'dofollow',
      '--cost-cents', '9900',
      '--badge-required',
      '--follow-up-at', '2026-12-31T00:00:00Z',
      '--owner-channel', 'inbox',
      '--notes', 'Waiting for email verify',
      '--verify',
      '--output', 'json',
    ]);
    expect(full.code, full.stderr).toBe(0);
    expect(requests[1]?.body).toEqual({
      placements: [
        {
          kind: 'directory',
          sourceDomain: 'betalist.com',
          title: 'BetaList',
          targetUrls: ['https://acme.com/', 'https://acme.com/pricing'],
          status: 'needs_verification',
          linkRel: 'dofollow',
          costCents: 9900,
          badgeRequired: true,
          followUpAt: '2026-12-31T00:00:00Z',
          ownerChannel: 'inbox',
          notes: 'Waiting for email verify',
        },
      ],
      verifyLive: true,
    });
  });

  test('upsert supports --file batch JSON and validates required args/cost', async () => {
    const missing = await runCli(['authority', 'placement', 'upsert', '6', '--kind', 'directory']);
    expect(missing.code).toBe(2);

    const badCost = await runCli([
      'authority', 'placement', 'upsert', '6',
      '--kind', 'directory', '--domain', 'x.com', '--title', 'X', '--cost-cents', '-5',
    ]);
    expect(badCost.code).toBe(2);

    const batchPath = join(tmpWork, 'batch.json');
    writeFileSync(batchPath, JSON.stringify([
      { kind: 'article', sourceDomain: 'dev.to', title: 'Launch post', listingUrl: 'https://dev.to/acme/launch' },
    ]));
    const batch = await runCli([
      'authority', 'placement', 'upsert', '6', '--file', batchPath, '--verify', '--output', 'json',
    ]);
    expect(batch.code, batch.stderr).toBe(0);
    expect(requests[1]?.body).toEqual({
      placements: [
        { kind: 'article', sourceDomain: 'dev.to', title: 'Launch post', listingUrl: 'https://dev.to/acme/launch' },
      ],
      verifyLive: true,
    });
  });

  test('auth status omits org when server returns no org metadata instead of using local workspace alias', async () => {
    const loginRes = await runCli(
      ['auth', 'login', '--workspace', 'alias_only', '--token', 'tok_no_org', '--api', baseUrl],
      { withToken: false },
    );
    expect(loginRes.code, loginRes.stderr).toBe(0);

    const statusRes = await runCli(
      ['auth', 'status', '--workspace', 'alias_only', '--output', 'json'],
      { withToken: false },
    );
    expect(statusRes.code, statusRes.stderr).toBe(0);
    const parsed = JSON.parse(statusRes.stdout);
    expect(parsed.workspace).toBe('alias_only');
    expect('org' in parsed).toBe(false);
    expect(parsed.org).toBeUndefined();
  });

  test('verify sends action verify_live with optional placementIds and validates --ids', async () => {
    for (const badIds of ['1,abc', ',', '', '   ', '1,', ',2', '1,,2', '1, ,2']) {
      requests = [];
      const bad = await runCli(['authority', 'placement', 'verify', '6', `--ids=${badIds}`, '--output', 'json']);
      expect(bad.code, `--ids=${JSON.stringify(badIds)} stderr=${bad.stderr}`).toBe(2);
      expect(JSON.parse(bad.stderr).error.code).toBe('invalid_flag');
      expect(requests).toHaveLength(0);
    }

    requests = [];
    const bareIds = await runCli(['authority', 'placement', 'verify', '6', '--ids', '--output', 'json']);
    expect(bareIds.code, bareIds.stderr).toBe(2);
    expect(JSON.parse(bareIds.stderr).error.code).toBe('invalid_flag');
    expect(requests).toHaveLength(0);

    requests = [];
    const all = await runCli(['authority', 'placement', 'verify', '6', '--output', 'json']);
    expect(all.code, all.stderr).toBe(0);
    expect(requests[1]?.body).toEqual({ action: 'verify_live' });

    requests = [];
    const subset = await runCli(['authority', 'placement', 'verify', '6', '--ids', '1,2', '--output', 'table']);
    expect(subset.code, subset.stderr).toBe(0);
    expect(requests[1]?.body).toEqual({ action: 'verify_live', placementIds: [1, 2] });
    expect(subset.stderr).toContain('verified=1');
  });

  test('retire sends retirePlacementKeys and requires --key', async () => {
    const missing = await runCli(['authority', 'placement', 'retire', '6']);
    expect(missing.code).toBe(2);

    for (const badArgs of [
      ['authority', 'placement', 'retire', '6', '--key', '--output', 'json'],
      ['authority', 'placement', 'upsert', '6', '--kind', 'directory', '--domain', '--title', 'Foo', '--output', 'json'],
      ['authority', 'placement', 'upsert', '6', '--kind', 'directory', '--domain', 'acme.com', '--title', '--output', 'json'],
      ['authority', 'placement', 'upsert', '6', '--kind', 'directory', '--domain', 'acme.com', '--title', 'Foo', '--listing-url', '--output', 'json'],
      ['authority', 'placement', 'upsert', '6', '--kind', 'directory', '--domain', 'acme.com', '--title', 'Foo', '--target-url', '--output', 'json'],
    ]) {
      requests = [];
      const bad = await runCli(badArgs);
      expect(bad.code, `args=${badArgs.join(' ')} stderr=${bad.stderr}`).toBe(2);
      expect(JSON.parse(bad.stderr).error.code).toBe('invalid_flag');
      expect(requests).toHaveLength(0);
    }

    requests = [];
    const res = await runCli([
      'authority', 'placement', 'retire', '6', '--key', 'directory:saashub.com', '--output', 'json',
    ]);
    expect(res.code, res.stderr).toBe(0);
    expect(requests[1]?.body).toEqual({ retirePlacementKeys: ['directory:saashub.com'] });
  });

  test('site submissions warns deprecation to stderr only after success so JSON error envelopes stay clean', async () => {
    const failed = await runCli(
      ['--workspace', 'nonexistent_slot_xyz', 'site', 'submissions', '6', '--output', 'json'],
      { withToken: false },
    );
    expect(failed.code).toBe(2);
    expect(failed.stdout).toBe('');
    const errEnv = JSON.parse(failed.stderr);
    expect(errEnv.error.code).toBe('workspace_not_found');
    expect(failed.stderr).not.toContain('deprecated');

    const apiFailed = await runCli(
      ['site', 'submissions', '6', '--api', baseUrl, '--token', 'tok_fail_submissions', '--output', 'json'],
      { withToken: false },
    );
    expect(apiFailed.code).toBe(1);
    expect(apiFailed.stdout).toBe('');
    const apiErrEnv = JSON.parse(apiFailed.stderr);
    expect(apiErrEnv.error.code).toBe('unauthorized');
    expect(apiFailed.stderr).not.toContain('deprecated');

    const res = await runCli(['site', 'submissions', '6', '--output', 'json']);
    expect(res.code, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toEqual([]);
    expect(res.stderr).toContain('deprecated');
    expect(res.stderr).toContain('arcops authority placement ls');
  });
});
