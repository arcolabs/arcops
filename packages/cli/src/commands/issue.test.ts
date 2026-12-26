import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { COMMAND_ALIASES, COMMANDS, DISPATCH_COMMANDS } from './index';
import { VERBS } from '../verbs/registry';

const MAIN = resolve(import.meta.dir, '..', 'main.ts');

let tmpHome: string;
let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
let requests: Array<{
  method: string;
  pathname: string;
  searchParams: Record<string, string>;
  body: unknown;
}> = [];
let nextResponseOverride: ((req: Request, url: URL) => Response | undefined) | null = null;

const SAMPLE_ISSUE = {
  id: 42,
  issue_uid: 'iss_abc123',
  site_id: 7,
  site_name: 'Acme',
  site_domain: 'acme.com',
  site_logo_url: null,
  kind: 'url_probe',
  severity: 'critical',
  status: 'open',
  fingerprint: 'url_probe:/pricing:404',
  title: 'Pricing page returning 404',
  summary: 'GET https://acme.com/pricing returned HTTP 404 during hourly probe.',
  evidence_json: {
    url: 'https://acme.com/pricing',
    observed: 404,
    threshold: 200,
  },
  verification_mode: 'instant_probe',
  verification_result_json: null,
  claimed_by_type: null,
  claimed_by_label: null,
  claimed_at: null,
  pr_url: null,
  resolution_note: null,
  verifying_since: null,
  verify_after: null,
  snoozed_until: null,
  first_seen_at: '2026-12-10T05:00:00Z',
  last_seen_at: '2026-12-10T06:00:00Z',
  resolved_at: null,
  created_at: '2026-12-10T05:00:00Z',
  updated_at: '2026-12-10T06:00:00Z',
  handoff_prompt: 'Inspect acme.com /pricing route and fix 404.',
};

async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(
    [process.execPath, MAIN, ...args, '--api', baseUrl, '--token', 'test-token'],
    {
      env: { ...process.env, HOME: tmpHome, NO_COLOR: '1' },
      stdin: 'ignore',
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
  tmpHome = mkdtempSync(join(tmpdir(), 'arcops-issue-test-'));
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (nextResponseOverride) {
        const overridden = nextResponseOverride(req, url);
        if (overridden) {
          nextResponseOverride = null;
          return overridden;
        }
      }

      const rawBody = req.method === 'GET' ? '' : await req.text();
      const body = rawBody ? JSON.parse(rawBody) : undefined;
      const searchParams: Record<string, string> = {};
      for (const [k, v] of url.searchParams.entries()) searchParams[k] = v;
      requests.push({ method: req.method, pathname: url.pathname, searchParams, body });

      if (url.pathname === '/api/sites' && req.method === 'GET') {
        return Response.json({
          sites: [
            { id: 7, domain: 'acme.com', name: 'Acme' },
            { id: 9, domain: 'beta.dev', name: 'Beta' },
          ],
        });
      }

      if (url.pathname === '/api/workspace/issues' && req.method === 'GET') {
        return Response.json({
          issues: [SAMPLE_ISSUE],
          counts: { attention: 1, in_progress: 0, verifying: 0, resolved: 3 },
        });
      }

      if (url.pathname === '/api/workspace/issues' && req.method === 'POST') {
        const b = body as Record<string, unknown>;
        return Response.json(
          {
            issue: {
              ...SAMPLE_ISSUE,
              id: 99,
              issue_uid: 'iss_new99',
              site_id: b.site_id,
              title: b.title,
              summary: b.summary,
              kind: b.kind ?? 'manual',
              severity: b.severity ?? 'warning',
              fingerprint: b.fingerprint ?? null,
              verification_mode: b.verification_mode ?? 'manual',
            },
          },
          { status: 201 },
        );
      }

      if (
        (url.pathname === '/api/workspace/issues/42' ||
          url.pathname === '/api/workspace/issues/iss_abc123') &&
        req.method === 'GET'
      ) {
        return Response.json({
          issue: SAMPLE_ISSUE,
          handoff_prompt: SAMPLE_ISSUE.handoff_prompt,
        });
      }

      if (url.pathname === '/api/workspace/issues/42/claim' && req.method === 'POST') {
        const b = body as { claimed_by_type?: string; claimed_by_label?: string };
        return Response.json({
          issue: {
            ...SAMPLE_ISSUE,
            status: 'in_progress',
            claimed_by_type: b.claimed_by_type ?? 'agent_cli',
            claimed_by_label: b.claimed_by_label ?? 'agent-cli',
            claimed_at: '2026-12-10T06:05:00Z',
          },
        });
      }

      if (url.pathname === '/api/workspace/issues/42/submit' && req.method === 'POST') {
        const b = body as {
          pr_url?: string;
          resolution_note?: string;
          run_verify?: boolean;
          mark_resolved?: boolean;
        };
        const verificationResult = b.run_verify
          ? {
              passed: true,
              checked_at: '2026-12-10T06:10:00Z',
              detail: 'HTTP 200 OK',
            }
          : null;
        return Response.json({
          issue: {
            ...SAMPLE_ISSUE,
            status: b.mark_resolved || b.run_verify ? 'resolved' : 'verifying',
            pr_url: b.pr_url ?? null,
            resolution_note: b.resolution_note ?? null,
            verification_result_json: verificationResult,
          },
          verification_result: verificationResult,
        });
      }

      if (url.pathname === '/api/workspace/issues/42/verify' && req.method === 'POST') {
        const verificationResult = {
          passed: true,
          checked_at: '2026-12-10T06:12:00Z',
          detail: 'Probe returned HTTP 200',
        };
        return Response.json({
          passed: true,
          issue: {
            ...SAMPLE_ISSUE,
            status: 'resolved',
            resolved_at: '2026-12-10T06:12:00Z',
            verification_result_json: verificationResult,
          },
          verification_result: verificationResult,
        });
      }

      if (url.pathname === '/api/workspace/issues/42/dismiss' && req.method === 'POST') {
        const b = body as { reason?: string; snooze_hours?: number };
        return Response.json({
          issue: {
            ...SAMPLE_ISSUE,
            status: b.snooze_hours ? 'open' : 'dismissed',
            snoozed_until: b.snooze_hours ? '2026-12-11T06:00:00Z' : null,
            resolution_note: b.reason ?? null,
          },
        });
      }

      return Response.json(
        { error: { code: 'not_found', message: `Unhandled route ${req.method} ${url.pathname}` } },
        { status: 404 },
      );
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server?.stop(true);
  if (tmpHome) rmSync(tmpHome, { recursive: true, force: true });
});

beforeEach(() => {
  requests = [];
  nextResponseOverride = null;
});

describe('issue CLI registration & alias', () => {
  test('registers all 7 issue verbs in COMMANDS, DISPATCH_COMMANDS, VERBS, and issues alias', () => {
    const expectedIds = [
      'issue:ls',
      'issue:show',
      'issue:claim',
      'issue:submit',
      'issue:verify',
      'issue:dismiss',
      'issue:create',
    ];
    expect(VERBS.filter((v) => v.id.startsWith('issue:')).map((v) => v.id)).toEqual(expectedIds);
    expect(COMMANDS.filter((c) => c.path[0] === 'issue').map((c) => c.path.join(':'))).toEqual(
      expectedIds,
    );
    expect(
      DISPATCH_COMMANDS.filter((c) => c.path[0] === 'issue').map((c) => c.path.join(':')),
    ).toEqual(expectedIds);
    expect(COMMAND_ALIASES.issues).toBe('issue');
  });

  test('`issues` alias routes subcommands and --help identically to `issue`', async () => {
    const helpRes = await runCli(['issues', '--help']);
    expect(helpRes.code, helpRes.stderr).toBe(0);
    expect(helpRes.stdout).toContain('Subcommands of `arcops issues`:');
    expect(helpRes.stdout).toContain('ls');
    expect(helpRes.stdout).toContain('submit');

    const lsRes = await runCli(['issues', 'ls', '--output', 'json']);
    expect(lsRes.code, lsRes.stderr).toBe(0);
    expect(requests.map((r) => `${r.method} ${r.pathname}`)).toEqual(['GET /api/workspace/issues']);
  });
});

describe('arcops issue ls', () => {
  test('resolves domain --site and forwards query filters in JSON mode', async () => {
    const res = await runCli([
      'issue',
      'ls',
      '--site',
      'acme.com',
      '--status',
      'attention',
      '--kind',
      'url_probe',
      '--severity',
      'critical',
      '--limit',
      '10',
      '--output',
      'json',
    ]);
    expect(res.code, res.stderr).toBe(0);
    expect(requests).toEqual([
      { method: 'GET', pathname: '/api/sites', searchParams: {}, body: undefined },
      {
        method: 'GET',
        pathname: '/api/workspace/issues',
        searchParams: {
          site_id: '7',
          status: 'attention',
          kind: 'url_probe',
          severity: 'critical',
          limit: '10',
        },
        body: undefined,
      },
    ]);
    const parsed = JSON.parse(res.stdout) as { issues: unknown[]; counts: { attention: number } };
    expect(parsed.issues).toHaveLength(1);
    expect(parsed.counts.attention).toBe(1);
  });

  test('passes numeric --site directly without fetching /api/sites and renders table mode', async () => {
    const res = await runCli(['issue', 'ls', '--site', '7', '--output', 'table']);
    expect(res.code, res.stderr).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.searchParams.site_id).toBe('7');
    expect(res.stderr).toContain('attention=1');
    expect(res.stdout).toContain('SEVERITY');
    expect(res.stdout).toContain('Pricing page returning 404');
    expect(res.stdout).toContain('acme.com');
  });

  test('renders `(no rows)` in table mode when empty', async () => {
    nextResponseOverride = (_req, url) =>
      url.pathname === '/api/workspace/issues'
        ? Response.json({ issues: [], counts: { attention: 0, in_progress: 0, verifying: 0, resolved: 0 } })
        : undefined;
    const res = await runCli(['issue', 'ls', '--output', 'table']);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe('(no rows)');
  });

  test('rejects invalid --status, --kind, --severity, and --limit with exit 2', async () => {
    for (const args of [
      ['issue', 'ls', '--status', 'bogus'],
      ['issue', 'ls', '--kind', 'bogus'],
      ['issue', 'ls', '--severity', 'urgent'],
      ['issue', 'ls', '--limit', '0'],
      ['issue', 'ls', '--limit', '-5'],
      ['issue', 'ls', '--limit', 'abc'],
    ]) {
      const res = await runCli(args);
      expect(res.code, `args=${args.join(' ')}`).toBe(2);
      expect(requests).toHaveLength(0);
    }
  });
});

describe('arcops issue show', () => {
  test('supports numeric id and UID, returning JSON or table/KV details', async () => {
    const jsonRes = await runCli(['issue', 'show', '42', '--output', 'json']);
    expect(jsonRes.code, jsonRes.stderr).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as { issue: { id: number }; handoff_prompt: string };
    expect(parsed.issue.id).toBe(42);
    expect(parsed.handoff_prompt).toContain('Inspect acme.com');

    const tableRes = await runCli(['issue', 'show', 'iss_abc123', '--output', 'table']);
    expect(tableRes.code, tableRes.stderr).toBe(0);
    expect(tableRes.stdout).toContain('iss_abc123');
    expect(tableRes.stdout).toContain('Pricing page returning 404');
    expect(tableRes.stdout).toContain('handoff_prompt');
    expect(requests.map((r) => r.pathname)).toEqual([
      '/api/workspace/issues/42',
      '/api/workspace/issues/iss_abc123',
    ]);
  });

  test('rejects missing or invalid issueId with exit 2', async () => {
    for (const args of [
      ['issue', 'show'],
      ['issue', 'show', '0'],
      ['issue', 'show', '-1'],
      ['issue', 'show', '../secret'],
    ]) {
      const res = await runCli(args);
      expect(res.code, `args=${args.join(' ')}`).toBe(2);
      expect(requests).toHaveLength(0);
    }
  });
});

describe('arcops issue claim', () => {
  test('posts agent_cli + default hostname label when --label is omitted', async () => {
    const res = await runCli(['issue', 'claim', '42', '--output', 'json']);
    expect(res.code, res.stderr).toBe(0);
    const req = requests[0]!;
    expect(req.method).toBe('POST');
    expect(req.pathname).toBe('/api/workspace/issues/42/claim');
    const expectedDefault = hostname().trim() ? `agent-cli@${hostname().trim()}` : 'agent-cli';
    expect(req.body).toEqual({
      claimed_by_type: 'agent_cli',
      claimed_by_label: expectedDefault,
    });
    const parsed = JSON.parse(res.stdout) as { issue: { status: string; claimed_by_label: string } };
    expect(parsed.issue.status).toBe('in_progress');
    expect(parsed.issue.claimed_by_label).toBe(expectedDefault);
  });

  test('uses custom --label and renders table output', async () => {
    const res = await runCli(['issue', 'claim', '42', '--label', 'claude-maco', '--output', 'table']);
    expect(res.code, res.stderr).toBe(0);
    expect(requests[0]?.body).toEqual({
      claimed_by_type: 'agent_cli',
      claimed_by_label: 'claude-maco',
    });
    expect(res.stderr).toContain('Claimed issue #42 as claude-maco');
    expect(res.stdout).toContain('in_progress');
  });
});

describe('arcops issue submit', () => {
  test('sends pr_url, resolution_note, run_verify, and mark_resolved flags', async () => {
    const res = await runCli([
      'issue',
      'submit',
      '42',
      '--pr',
      'https://github.com/arcolabs/acme/pull/18',
      '--note',
      'Restored pricing route',
      '--output',
      'json',
    ]);
    expect(res.code, res.stderr).toBe(0);
    expect(requests[0]?.body).toEqual({
      pr_url: 'https://github.com/arcolabs/acme/pull/18',
      resolution_note: 'Restored pricing route',
      run_verify: true,
      mark_resolved: false,
    });

    const resNoVerify = await runCli([
      'issue',
      'submit',
      '42',
      '--no-verify',
      '--resolve',
      '--output',
      'table',
    ]);
    expect(resNoVerify.code, resNoVerify.stderr).toBe(0);
    expect(requests[1]?.body).toEqual({
      run_verify: false,
      mark_resolved: true,
    });
    expect(resNoVerify.stderr).toContain('Submitted fix for issue #42');
    expect(resNoVerify.stdout).toContain('resolved');
  });

  test('rejects invalid PR URLs with exit 2', async () => {
    for (const badPr of ['not-a-url', 'ftp://github.com/a/b', 'javascript:alert(1)', '']) {
      const res = await runCli(['issue', 'submit', '42', '--pr', badPr]);
      expect(res.code, `pr=${badPr}`).toBe(2);
      expect(requests).toHaveLength(0);
    }
  });
});

describe('arcops issue verify', () => {
  test('posts empty JSON body and handles passed/failed/pending output', async () => {
    const jsonRes = await runCli(['issue', 'verify', '42', '--output', 'json']);
    expect(jsonRes.code, jsonRes.stderr).toBe(0);
    expect(requests[0]).toEqual({
      method: 'POST',
      pathname: '/api/workspace/issues/42/verify',
      searchParams: {},
      body: {},
    });
    const parsed = JSON.parse(jsonRes.stdout) as { passed: boolean; issue: { status: string } };
    expect(parsed.passed).toBe(true);
    expect(parsed.issue.status).toBe('resolved');

    nextResponseOverride = (_req, url) =>
      url.pathname === '/api/workspace/issues/42/verify'
        ? Response.json({
            passed: null,
            issue: { ...SAMPLE_ISSUE, status: 'verifying' },
            verification_result: {
              passed: null,
              pending_window: true,
              checked_at: '2026-12-10T06:15:00Z',
              detail: 'Waiting for 7d metric window',
            },
          })
        : undefined;
    const pendingRes = await runCli(['issue', 'verify', '42', '--output', 'table']);
    expect(pendingRes.code, pendingRes.stderr).toBe(0);
    expect(pendingRes.stderr).toContain('Verification pending for issue #42');
    expect(pendingRes.stdout).toContain('Waiting for 7d metric window');
  });
});

describe('arcops issue dismiss', () => {
  test('posts reason and snooze_hours', async () => {
    const res = await runCli([
      'issue',
      'dismiss',
      '42',
      '--snooze',
      '24',
      '--reason',
      'Waiting on DNS propagation',
      '--output',
      'table',
    ]);
    expect(res.code, res.stderr).toBe(0);
    expect(requests[0]?.body).toEqual({
      reason: 'Waiting on DNS propagation',
      snooze_hours: 24,
    });
    expect(res.stderr).toContain('Snoozed issue #42 for 24h');
    expect(res.stdout).toContain('2026-12-11T06:00:00Z');
  });

  test('rejects invalid snooze hours with exit 2', async () => {
    for (const badSnooze of ['0', '-4', '1.5', '721', 'abc']) {
      const res = await runCli(['issue', 'dismiss', '42', '--snooze', badSnooze]);
      expect(res.code, `snooze=${badSnooze}`).toBe(2);
      expect(requests).toHaveLength(0);
    }
  });
});

describe('arcops issue create', () => {
  test('resolves domain site and sends full payload', async () => {
    const res = await runCli([
      'issue',
      'create',
      'acme.com',
      '--title',
      'Checkout webhook failing',
      '--summary',
      'Stripe returned 500 on /api/stripe/webhook',
      '--kind',
      'integration_health',
      '--severity',
      'critical',
      '--fingerprint',
      'stripe:webhook:500',
      '--verification-mode',
      'instant_probe',
      '--output',
      'json',
    ]);
    expect(res.code, res.stderr).toBe(0);
    expect(requests).toEqual([
      { method: 'GET', pathname: '/api/sites', searchParams: {}, body: undefined },
      {
        method: 'POST',
        pathname: '/api/workspace/issues',
        searchParams: {},
        body: {
          site_id: 7,
          title: 'Checkout webhook failing',
          summary: 'Stripe returned 500 on /api/stripe/webhook',
          kind: 'integration_health',
          severity: 'critical',
          fingerprint: 'stripe:webhook:500',
          verification_mode: 'instant_probe',
        },
      },
    ]);
    const parsed = JSON.parse(res.stdout) as { issue: { id: number; site_id: number } };
    expect(parsed.issue.id).toBe(99);
    expect(parsed.issue.site_id).toBe(7);
  });

  test('accepts numeric site id directly and renders table output', async () => {
    const res = await runCli([
      'issue',
      'create',
      '7',
      '--title',
      'Broken blog link',
      '--summary',
      '404 on /blog/intro',
      '--output',
      'table',
    ]);
    expect(res.code, res.stderr).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.body).toEqual({
      site_id: 7,
      title: 'Broken blog link',
      summary: '404 on /blog/intro',
    });
    expect(res.stderr).toContain('Created issue #99');
    expect(res.stdout).toContain('Broken blog link');
  });

  test('rejects missing title/summary/site or invalid enums with exit 2', async () => {
    for (const args of [
      ['issue', 'create', '--title', 'A', '--summary', 'B'],
      ['issue', 'create', 'acme.com', '--summary', 'Missing title'],
      ['issue', 'create', 'acme.com', '--title', 'Missing summary'],
      ['issue', 'create', 'acme.com', '--title', '', '--summary', 'Empty title'],
      ['issue', 'create', 'acme.com', '--title', 'T', '--summary', 'S', '--kind', 'invalid'],
      ['issue', 'create', 'acme.com', '--title', 'T', '--summary', 'S', '--severity', 'fatal'],
      ['issue', 'create', 'acme.com', '--title', 'T', '--summary', 'S', '--verification-mode', 'auto'],
    ]) {
      const res = await runCli(args);
      expect(res.code, `args=${args.join(' ')}`).toBe(2);
      expect(requests).toHaveLength(0);
    }
  });
});

describe('issue CLI API error handling', () => {
  test('surfaces structured server errors on stderr in JSON mode and exits 1', async () => {
    nextResponseOverride = () =>
      Response.json(
        {
          error: {
            code: 'agent_runtime_forbidden',
            message: 'agent_runtime keys cannot access workspace issues',
          },
        },
        { status: 403 },
      );
    const res = await runCli(['issue', 'ls', '--output', 'json']);
    expect(res.code).toBe(1);
    expect(res.stdout).toBe('');
    const errObj = JSON.parse(res.stderr) as { error: { code: string; status: number } };
    expect(errObj.error.code).toBe('agent_runtime_forbidden');
    expect(errObj.error.status).toBe(403);
  });
});

describe('issue show playbook & authority_broken_backlink kind (Phase 2)', () => {
  test('issue show renders playbook.summary, playbook.steps, playbook.recommended_commands, and verification_hint in table mode', async () => {
    nextResponseOverride = () =>
      Response.json({
        issue: {
          ...SAMPLE_ISSUE,
          kind: 'authority_broken_backlink',
          playbook: {
            summary: 'Restore or 301 redirect the broken backlink target URL.',
            steps: [
              'Check the target URL route in the app router.',
              'Add a 301 redirect or restore the missing page.',
              'Open a Draft PR and verify HTTP 200.',
            ],
            recommended_commands: [
              'arcops authority broken acme.com',
              'arcops issue verify 42',
            ],
            verification_hint: 'Instant HTTP probe confirms status < 400.',
          },
        },
        handoff_prompt: SAMPLE_ISSUE.handoff_prompt,
      });

    const res = await runCli(['issue', 'show', '42', '--output', 'table']);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toContain('playbook_summary');
    expect(res.stdout).toContain('Restore or 301 redirect the broken backlink target URL.');
    expect(res.stdout).toContain('playbook_steps');
    expect(res.stdout).toContain('1. Check the target URL route in the app router.');
    expect(res.stdout).toContain('2. Add a 301 redirect or restore the missing page.');
    expect(res.stdout).toContain('playbook_commands');
    expect(res.stdout).toContain('arcops authority broken acme.com');
    expect(res.stdout).toContain('arcops issue verify 42');
    expect(res.stdout).toContain('verification_hint');
    expect(res.stdout).toContain('Instant HTTP probe confirms status < 400.');
  });

  test('issue ls and issue create accept authority_broken_backlink kind', async () => {
    const lsRes = await runCli(['issue', 'ls', '--kind', 'authority_broken_backlink', '--output', 'json']);
    expect(lsRes.code, lsRes.stderr).toBe(0);
    expect(requests[0]?.searchParams.kind).toBe('authority_broken_backlink');

    const createRes = await runCli([
      'issue',
      'create',
      'acme.com',
      '--title',
      'Broken backlink /guide',
      '--summary',
      '12 referring domains point to /guide (404)',
      '--kind',
      'authority_broken_backlink',
      '--output',
      'json',
    ]);
    expect(createRes.code, createRes.stderr).toBe(0);
    expect(requests[2]?.body).toMatchObject({ kind: 'authority_broken_backlink' });
  });
});
