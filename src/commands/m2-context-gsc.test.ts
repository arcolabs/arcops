import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const MAIN = resolve(import.meta.dir, '..', 'main.ts');

interface RecordedRequest {
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
}

let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;
let tmpHome: string;
let requests: RecordedRequest[] = [];
let tgVerifiedMode = true;
let anomaliesList: Array<Record<string, unknown>> = [];

async function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(
    [process.execPath, MAIN, ...args, '--api', baseUrl, '--token', 'test-token'],
    {
      env: {
        ...process.env,
        HOME: tmpHome,
        NO_COLOR: '1',
      },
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
  tmpHome = mkdtempSync(join(tmpdir(), 'arcops-cli-m2-test-'));

  server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      requests.push({
        method: req.method,
        pathname: url.pathname,
        searchParams: url.searchParams,
      });

      if (url.pathname === '/api/sites' && req.method === 'GET') {
        return Response.json({ sites: [{ id: 1, domain: 'example.com' }] });
      }

      if (url.pathname === '/api/sites/1/inbox/threads/55' && req.method === 'GET') {
        return Response.json({
          thread: {
            id: 55,
            channel: 'telegram',
            visibility: 'public_group',
            tg_username: 'alice_tg',
            subject: 'Renewal question',
            status: 'open',
            unread_for_ops: 1,
            assignee_email: null,
          },
          messages: [
            {
              id: 101,
              direction: 'inbound',
              from_email: null,
              sender_handle: 'alice_tg',
              subject: 'Renewal question',
              received_at: '2026-12-08T10:00:00Z',
            },
          ],
          drafts: [],
        });
      }

      if (url.pathname === '/api/sites/1/inbox/threads/55/context' && req.method === 'GET') {
        if (!tgVerifiedMode) {
          return Response.json({
            channel: 'telegram',
            visibility: 'public_group',
            tg_verified: false,
            tg_user_id: 9001,
            tg_username: 'alice_tg',
            customer_matched: false,
            product_user_id: null,
            counterparty_email: null,
            stripe: { matched: false },
            attribution: null,
            other_threads: [],
          });
        }
        return Response.json({
          channel: 'telegram',
          visibility: 'public_group',
          tg_verified: true,
          tg_user_id: 9001,
          tg_username: 'alice_tg',
          customer_matched: true,
          product_user_id: 42,
          counterparty_email: 'alice@buyer.com',
          stripe: {
            matched: true,
            lifetime_gross_cents: 4900,
            lifetime_refund_cents: 0,
            lifetime_net_cents: 4900,
            refund_count: 0,
            subscription: {
              status: 'active',
              mrr_cents: 1900,
              plan_interval: 'month',
            },
          },
          attribution: {
            first: { source: 'google', referrer: 'google.com', landing: '/pricing' },
            last: { source: 'newsletter', referrer: null, landing: '/upgrade' },
          },
          other_threads: [
            { id: 19, channel: 'email', site_domain: 'example.com', status: 'closed' },
          ],
        });
      }

      if (url.pathname === '/api/sites/1/gsc/anomalies' && req.method === 'GET') {
        return Response.json({
          site_id: 1,
          domain: 'example.com',
          checked_at: '2026-12-08T12:00:00Z',
          anchor_date: '2026-12-05',
          thresholds: {
            drop_pct: Number(url.searchParams.get('drop_pct') ?? 40),
            min_baseline_clicks_weekly: Number(url.searchParams.get('min_clicks') ?? 50),
            min_baseline_impressions_weekly: Number(url.searchParams.get('min_impressions') ?? 500),
          },
          metrics: {
            anchor_date: '2026-12-05',
            recent_days: 7,
            baseline_days: 28,
            recent_7d: { clicks: 40, impressions: 1000 },
            baseline_weekly: { clicks: 100, impressions: 1500 },
            clicks_change_pct: -60,
            impressions_change_pct: -33.3,
          },
          urls_checked:
            url.searchParams.get('check_urls') === 'false'
              ? []
              : [{ url: 'https://example.com/', http_status: 200, canonical_url: 'https://example.com/', has_noindex: false, error: null, anomalies: [] }],
          anomalies: anomaliesList,
        });
      }

      return Response.json({ error: { message: `Unhandled: ${req.method} ${url.pathname}` } }, { status: 404 });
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
  tgVerifiedMode = true;
  anomaliesList = [];
});

describe('M2 CLI: inbox show --with-context & gsc anomalies', () => {
  test('inbox show --with-context surfaces verified TG customer LTV, attribution, and prior threads', async () => {
    const textRes = await runCli(['inbox', 'show', 'example.com', '55', '--with-context', '--output', 'text']);
    expect(textRes.code).toBe(0);
    expect(textRes.stderr).toContain('Channel: telegram (public_group)');
    expect(textRes.stderr).toContain('TG verified · alice@buyer.com · LTV $49.00');
    expect(textRes.stderr).toContain('sub=active ($19.00/mo)');
    expect(textRes.stderr).toContain('Attribution: first=google (/pricing)  last=newsletter (/upgrade)');
    expect(textRes.stderr).toContain('Prior threads: Mail #19 (example.com)');

    const jsonRes = await runCli(['inbox', 'show', 'example.com', '55', '--with-context', '--output', 'json']);
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as { context: { tg_verified: boolean; visibility: string } };
    expect(parsed.context.tg_verified).toBe(true);
    expect(parsed.context.visibility).toBe('public_group');
  });

  test('inbox show --with-context hides billing and warns when TG user is unverified', async () => {
    tgVerifiedMode = false;
    const textRes = await runCli(['inbox', 'show', 'example.com', '55', '--with-context', '--output', 'text']);
    expect(textRes.code).toBe(0);
    expect(textRes.stderr).toContain('Context: TG unverified (customer billing & history hidden)');
    expect(textRes.stderr).not.toContain('alice@buyer.com');

    const jsonRes = await runCli(['inbox', 'show', 'example.com', '55', '--with-context', '--output', 'json']);
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as { context: { tg_verified: boolean; customer_matched: boolean } };
    expect(parsed.context.tg_verified).toBe(false);
    expect(parsed.context.customer_matched).toBe(false);
  });

  test('gsc anomalies forwards threshold flags and renders alerts in text and json', async () => {
    anomaliesList = [
      {
        metric: 'gsc_clicks_drop_7d_vs_28d',
        severity: 'critical',
        window: '7d_vs_28d',
        observed: '40 vs 100/wk (-60%)',
        url: null,
        detail: '7d clicks dropped 60% below 28d weekly baseline',
      },
      {
        metric: 'url_noindex_detected',
        severity: 'critical',
        window: 'live_probe',
        observed: 'noindex',
        url: 'https://example.com/pricing',
        detail: 'robots meta contains noindex',
      },
    ];

    const textRes = await runCli([
      'gsc', 'anomalies', 'example.com',
      '--drop-pct', '30',
      '--min-clicks', '25',
      '--min-impressions', '200',
      '--no-url-check',
      '--output', 'text',
    ]);
    expect(textRes.code).toBe(0);
    const req = requests.find((r) => r.pathname === '/api/sites/1/gsc/anomalies');
    expect(req?.searchParams.get('drop_pct')).toBe('30');
    expect(req?.searchParams.get('min_clicks')).toBe('25');
    expect(req?.searchParams.get('min_impressions')).toBe('200');
    expect(req?.searchParams.get('check_urls')).toBe('false');
    expect(textRes.stderr).toContain('7d clicks=40 (-60%)');
    expect(textRes.stdout).toContain('gsc_clicks_drop_7d_vs_28d');
    expect(textRes.stdout).toContain('url_noindex_detected');
    expect(textRes.stdout).toContain('https://example.com/pricing');

    const jsonRes = await runCli(['gsc', 'anomalies', 'example.com', '--output', 'json']);
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as { anomalies: Array<{ metric: string }> };
    expect(parsed.anomalies).toHaveLength(2);
  });

  test('gsc anomalies reports clean healthy status when anomalies list is empty', async () => {
    const textRes = await runCli(['gsc', 'anomalies', 'example.com', '--output', 'text']);
    expect(textRes.code).toBe(0);
    expect(textRes.stderr).toContain('No GSC anomalies detected.');
  });
});
