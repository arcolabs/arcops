// Unit tests for the V1 §10 ops alert lane (ops-alerts.ts): the text
// formatter's caps, the Lark payload shape, the 6 h per-(code, site) dedupe,
// and the never-throw guarantee. Fetch is injected by replacing
// globalThis.fetch (same pattern as gsc-reauthorization.test.ts).

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import { formatOpsAlertText, resetOpsAlertDedupeForTests, sendOpsAlert } from './ops-alerts';

const originalFetch = globalThis.fetch;

type CapturedRequest = { url: string; init: RequestInit };

function mockFetch(impl?: (req: CapturedRequest) => Response) {
  const captured: CapturedRequest[] = [];
  globalThis.fetch = (async (url: any, init?: any) => {
    const req = { url: String(url), init: init ?? {} };
    captured.push(req);
    return impl ? impl(req) : new Response(JSON.stringify({ code: 0 }), { status: 200 });
  }) as typeof fetch;
  return captured;
}

function larkBody(req: CapturedRequest): { msg_type: string; content: { text: string } } {
  return JSON.parse(String(req.init.body));
}

beforeEach(async () => {
  process.env.ARCOPS_OPS_LARK_WEBHOOK_URL = 'https://open.feishu.cn/webhook/ops-test-token';
  delete process.env.ARCOPS_EDGE_TOKEN;
  delete process.env.ARCOPS_EDGE_URL;
  // No database in the unit suite: force the in-memory fallback path that
  // production uses only while the dedupe store is unreachable.
  delete process.env.DATABASE_URL;
  await resetOpsAlertDedupeForTests();
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  delete process.env.ARCOPS_OPS_LARK_WEBHOOK_URL;
  delete process.env.ARCOPS_EDGE_TOKEN;
  delete process.env.ARCOPS_EDGE_URL;
  await resetOpsAlertDedupeForTests();
});

describe('formatOpsAlertText', () => {
  test('renders header line with code, site, and title', () => {
    const text = formatOpsAlertText({ code: 'coding_handoff_stuck', siteId: 7, title: 'stuck' });
    expect(text).toBe('[Arcops ops] coding_handoff_stuck site=7 stuck');
  });

  test('renders null site as a dash', () => {
    const text = formatOpsAlertText({ code: 'provider_outage', title: 'down' });
    expect(text).toBe('[Arcops ops] provider_outage site=- down');
  });

  test('renders at most 6 detail lines as key: value', () => {
    const detail: Record<string, unknown> = {};
    for (let i = 1; i <= 9; i++) detail[`k${i}`] = `v${i}`;
    const lines = formatOpsAlertText({ code: 'c', title: 't', detail }).split('\n');
    expect(lines).toHaveLength(7); // header + 6 detail lines
    expect(lines[1]).toBe('k1: v1');
    expect(lines[6]).toBe('k6: v6');
  });

  test('stringifies non-string values and caps each value at 200 chars', () => {
    const long = 'x'.repeat(500);
    const text = formatOpsAlertText({
      code: 'c',
      title: 't',
      detail: { obj: { a: 1 }, long },
    });
    const lines = text.split('\n');
    expect(lines[1]).toBe('obj: {"a":1}');
    expect(lines[2]).toBe(`long: ${'x'.repeat(199)}…`);
  });

  test('a value of exactly 200 chars is not capped', () => {
    const exact = 'y'.repeat(200);
    const text = formatOpsAlertText({ code: 'c', title: 't', detail: { exact } });
    expect(text.split('\n')[1]).toBe(`exact: ${exact}`);
    const over = formatOpsAlertText({ code: 'c', title: 't', detail: { v: 'y'.repeat(201) } });
    expect(over.split('\n')[1]).toBe(`v: ${'y'.repeat(199)}…`);
  });
});

describe('sendOpsAlert', () => {
  test('posts a Lark text message to the ops webhook', async () => {
    const captured = mockFetch();
    await sendOpsAlert({ code: 'release_unverified', siteId: 3, title: 'merge not verified' });
    expect(captured).toHaveLength(1);
    expect(captured[0].url).toBe('https://open.feishu.cn/webhook/ops-test-token');
    expect(captured[0].init.signal).toBeInstanceOf(AbortSignal);
    const body = larkBody(captured[0]);
    expect(body.msg_type).toBe('text');
    expect(body.content.text).toBe('[Arcops ops] release_unverified site=3 merge not verified');
  });

  test('logs one line and returns without fetching when no webhook is configured', async () => {
    delete process.env.ARCOPS_OPS_LARK_WEBHOOK_URL;
    const captured = mockFetch();
    await sendOpsAlert({ code: 'c', title: 't' });
    expect(captured).toHaveLength(0);
  });

  test('dedupes the same code+siteId within 6 hours', async () => {
    const captured = mockFetch();
    await sendOpsAlert({ code: 'reasoning_run_stuck', siteId: 1, title: 'a' });
    await sendOpsAlert({ code: 'reasoning_run_stuck', siteId: 1, title: 'a again' });
    expect(captured).toHaveLength(1);
    // Same code, different site is a separate alert.
    await sendOpsAlert({ code: 'reasoning_run_stuck', siteId: 2, title: 'b' });
    // A null-site alert shares the code but not the site key.
    await sendOpsAlert({ code: 'reasoning_run_stuck', title: 'c' });
    expect(captured).toHaveLength(3);
  });

  test('an unreachable database falls back to the in-memory map and logs once', async () => {
    // A dead port refuses the connection fast (no connect_timeout wait). This
    // test is the only one that triggers the lazy systemDb import in this
    // process, so the pool is always built with the bogus URL.
    process.env.DATABASE_URL = 'postgresql://127.0.0.1:1/ops_alerts_unreachable';
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (msg: unknown) => errors.push(String(msg));
    try {
      const captured = mockFetch();
      await sendOpsAlert({ code: 'db_outage', siteId: 1, title: 'first' });
      // The fallback still dedupes in-process...
      await sendOpsAlert({ code: 'db_outage', siteId: 1, title: 'deduped by map' });
      expect(captured).toHaveLength(1);
      // ...and still alerts for a new key.
      await sendOpsAlert({ code: 'db_outage_other', siteId: 1, title: 'other key' });
      expect(captured).toHaveLength(2);
      const fallbackLogs = errors.filter((e) => e.includes('dedupe store unavailable'));
      expect(fallbackLogs).toHaveLength(1);
    } finally {
      console.error = originalError;
      delete process.env.DATABASE_URL;
    }
  });

  test('never throws on HTTP failure, transport failure, or a Lark error code', async () => {
    const rejected = mockFetch(() => {
      throw new Error('network down');
    });
    await sendOpsAlert({ code: 'c1', siteId: 1, title: 't' });
    expect(rejected).toHaveLength(1);

    const http500 = mockFetch(() => new Response('boom', { status: 500 }));
    await sendOpsAlert({ code: 'c2', siteId: 1, title: 't' });
    expect(http500).toHaveLength(1);

    const larkErr = mockFetch(
      () => new Response(JSON.stringify({ code: 9499, msg: 'bad webhook' }), { status: 200 }),
    );
    await sendOpsAlert({ code: 'c3', siteId: 1, title: 't' });
    expect(larkErr).toHaveLength(1);
  });

  test('emits structured incident event to Edge when ARCOPS_EDGE_TOKEN is configured', async () => {
    delete process.env.ARCOPS_OPS_LARK_WEBHOOK_URL;
    process.env.ARCOPS_EDGE_TOKEN = 'edge-test-token';
    const captured = mockFetch(
      () => new Response(JSON.stringify({ ok: true, seq: 1 }), { status: 202 }),
    );

    await sendOpsAlert({
      code: 'reasoning_run_stuck',
      siteId: 40,
      siteDomain: 'partner.example.com',
      severity: 'p0',
      title: 'run stuck > 30m',
      detail: { runId: 99 },
    });

    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe('https://edge.arcops.cc/v1/events');
    const headers = captured[0]!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer edge-test-token');
    const body = JSON.parse(String(captured[0]!.init.body));
    expect(body).toMatchObject({
      schema_version: 1,
      source: 'arcops-server',
      site: 'partner.example.com',
      category: 'incident',
      severity: 'p0',
      kind: 'reasoning_run_stuck',
      target: 'site:40',
      summary: 'run stuck > 30m',
      detail: { siteId: 40, siteDomain: 'partner.example.com', runId: 99 },
      fingerprint_hint: 'arcops-server:reasoning_run_stuck:40',
    });
    expect(typeof body.source_event_id).toBe('string');

    // Second alert within 6 h is deduped even across Edge transport.
    await sendOpsAlert({ code: 'reasoning_run_stuck', siteId: 40, title: 'dup' });
    expect(captured).toHaveLength(1);
  });

  test('normalizes bare ARCOPS_EDGE_URL to /v1/events', async () => {
    process.env.ARCOPS_EDGE_TOKEN = 'edge-test-token';
    process.env.ARCOPS_EDGE_URL = 'https://edge.example.test';
    const captured = mockFetch(() => new Response(JSON.stringify({ ok: true }), { status: 200 }));

    await sendOpsAlert({ code: 'provider_outage', title: 'down' });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe('https://edge.example.test/v1/events');
  });

  test('falls back to Lark webhook when Edge fails and ARCOPS_OPS_LARK_WEBHOOK_URL is set', async () => {
    process.env.ARCOPS_EDGE_TOKEN = 'edge-test-token';
    process.env.ARCOPS_OPS_LARK_WEBHOOK_URL = 'https://open.feishu.cn/webhook/ops-fallback';
    const calls: CapturedRequest[] = [];
    globalThis.fetch = (async (url: any, init?: any) => {
      const req = { url: String(url), init: init ?? {} };
      calls.push(req);
      if (calls.length === 1) return new Response('edge down', { status: 503 });
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }) as typeof fetch;

    await sendOpsAlert({ code: 'edge_fallback_check', siteId: 5, title: 'fallback ok' });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe('https://edge.arcops.cc/v1/events');
    expect(calls[1]!.url).toBe('https://open.feishu.cn/webhook/ops-fallback');
  });

  test('dedupes null-site alerts independently per scopeKey and includes scopeKey in Edge payload', async () => {
    const captured = mockFetch();
    await sendOpsAlert({
      code: 'feature_grant_expiring',
      siteId: null,
      scopeKey: 'grant:org-a:unified_inbox:expiring',
      title: 'org-a grant expiring',
    });
    await sendOpsAlert({
      code: 'feature_grant_expiring',
      siteId: null,
      scopeKey: 'grant:org-b:unified_inbox:expiring',
      title: 'org-b grant expiring',
    });
    // Same code + scopeKey within 6h is deduped.
    await sendOpsAlert({
      code: 'feature_grant_expiring',
      siteId: null,
      scopeKey: 'grant:org-a:unified_inbox:expiring',
      title: 'org-a dup',
    });
    expect(captured).toHaveLength(2);

    process.env.ARCOPS_EDGE_TOKEN = 'edge-test-token';
    const edgeCalls = mockFetch(() => new Response(JSON.stringify({ ok: true }), { status: 202 }));
    await sendOpsAlert({
      code: 'agent_runtime_offline',
      siteId: null,
      scopeKey: 'org:acme',
      title: 'runtime offline',
    });
    expect(edgeCalls).toHaveLength(1);
    const edgeBody = JSON.parse(String(edgeCalls[0]!.init.body));
    expect(edgeBody.site).toBe('arcops.cc');
    expect(edgeBody.target).toBe('org:acme');
    expect(edgeBody.fingerprint_hint).toBe('arcops-server:agent_runtime_offline:platform:org:acme');
  });

  test('does not consume the 6h dedupe window when Edge returns HTTP 401 or 5xx', async () => {
    delete process.env.ARCOPS_OPS_LARK_WEBHOOK_URL;
    process.env.ARCOPS_EDGE_TOKEN = 'edge-test-token';

    let attempt = 0;
    const captured = mockFetch(() => {
      attempt += 1;
      if (attempt === 1) return new Response('unauthorized', { status: 401 });
      if (attempt === 2) return new Response('upstream error', { status: 502 });
      return new Response(JSON.stringify({ ok: true }), { status: 202 });
    });

    await sendOpsAlert({
      code: 'retry_after_http_fail',
      siteId: 6,
      siteDomain: 'partner.example.com',
      title: 't1',
    });
    await sendOpsAlert({
      code: 'retry_after_http_fail',
      siteId: 6,
      siteDomain: 'partner.example.com',
      title: 't2',
    });
    await sendOpsAlert({
      code: 'retry_after_http_fail',
      siteId: 6,
      siteDomain: 'partner.example.com',
      title: 't3',
    });
    // Now that the 3rd attempt succeeded, the 4th attempt within 6h is deduped.
    await sendOpsAlert({
      code: 'retry_after_http_fail',
      siteId: 6,
      siteDomain: 'partner.example.com',
      title: 't4',
    });

    expect(captured).toHaveLength(3);
  });
});
