import { describe, expect, test } from 'bun:test';

import {
  MonidError,
  monidRunCostUsd,
  offloadedOutputLink,
  readProviderGateway,
  runMonidEndpoint,
  type MonidEndpoint,
} from './client';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const noFetch = (async () => {
  throw new Error('must not call Monid');
}) as unknown as typeof fetch;

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof MonidError) return error.code;
    throw error;
  }
  throw new Error('expected a MonidError');
}

describe('Monid gateway boundary', () => {
  test('routes only on an explicit monid switch', () => {
    expect(readProviderGateway(undefined)).toBe('direct');
    expect(readProviderGateway('')).toBe('direct');
    expect(readProviderGateway('monid ')).toBe('monid');
    expect(readProviderGateway('MONID')).toBe('monid');
    expect(readProviderGateway('mondi')).toBe('direct');
  });

  test('fails closed before any request without a key or outside the allowlist', async () => {
    expect(
      await failure(
        runMonidEndpoint({
          apiKey: null,
          provider: 'dataforseo',
          endpoint: '/serp/google-organic',
          input: {},
          timeoutMs: 1_000,
          fetchImpl: noFetch,
        }),
      ),
    ).toBe('monid_unconfigured');
    expect(
      await failure(
        runMonidEndpoint({
          apiKey: 'monid_test_key',
          provider: 'dataforseo',
          endpoint: '/backlinks/domain-intersection' as MonidEndpoint<'dataforseo'>,
          input: {},
          timeoutMs: 1_000,
          fetchImpl: noFetch,
        }),
      ),
    ).toBe('monid_endpoint_not_allowed');
  });

  test('returns output, run id and charged cost for a synchronous run', async () => {
    let request: { url: string; body: Record<string, unknown>; auth: string | null } | null = null;
    const result = await runMonidEndpoint({
      apiKey: 'monid_test_key',
      provider: 'dataforseo',
      endpoint: '/labs/keyword-ideas',
      input: { keywords: ['clipforge'] },
      timeoutMs: 5_000,
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        request = {
          url: String(url),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
          auth: new Headers(init?.headers).get('authorization'),
        };
        return json({
          runId: '01RUN',
          status: 'COMPLETED',
          output: [{ items: [] }],
          providerResponse: { httpStatus: 200 },
          cost: { value: 0.0126, currency: 'USD' },
        });
      }) as unknown as typeof fetch,
    });

    expect(request as unknown).toEqual({
      url: 'https://api.monid.ai/v1/run',
      body: {
        provider: 'dataforseo',
        endpoint: '/labs/keyword-ideas',
        input: { keywords: ['clipforge'] },
      },
      auth: 'Bearer monid_test_key',
    });
    expect(result).toEqual({ runId: '01RUN', output: [{ items: [] }], costUsd: 0.0126 });
  });

  test('passes query params via input.queryParams for pinned GET-style endpoints', async () => {
    let sentBody: Record<string, unknown> | null = null;
    const result = await runMonidEndpoint({
      apiKey: 'monid_test_key',
      provider: 'litescrape',
      endpoint: '/brave/search',
      input: {},
      query: { q: 'site:example.com', country: 'us', safesearch: 'moderate' },
      timeoutMs: 5_000,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return json({
          runId: '01BRAVE',
          status: 'COMPLETED',
          output: { organic_results: [] },
          providerResponse: { httpStatus: 200 },
          cost: { value: 0.00015, currency: 'USD' },
        });
      }) as unknown as typeof fetch,
    });

    expect(sentBody as unknown).toEqual({
      provider: 'litescrape',
      endpoint: '/brave/search',
      input: {
        queryParams: { q: 'site:example.com', country: 'us', safesearch: 'moderate' },
      },
    });
    expect(result.costUsd).toBe(0.00015);

    expect(
      await failure(
        runMonidEndpoint({
          apiKey: 'monid_test_key',
          provider: 'litescrape',
          endpoint: '/google/search' as MonidEndpoint<'litescrape'>,
          input: {},
          query: { q: 'test' },
          timeoutMs: 1_000,
          fetchImpl: noFetch,
        }),
      ),
    ).toBe('monid_endpoint_not_allowed');
    expect(
      await failure(
        runMonidEndpoint({
          apiKey: 'monid_test_key',
          provider: 'anyapi',
          endpoint: '/other.search' as MonidEndpoint<'anyapi'>,
          input: {},
          timeoutMs: 1_000,
          fetchImpl: noFetch,
        }),
      ),
    ).toBe('monid_endpoint_not_allowed');
  });

  test('sends body alongside queryParams when both input and query are provided', async () => {
    let sentBody: Record<string, unknown> | null = null;
    await runMonidEndpoint({
      apiKey: 'monid_test_key',
      provider: 'anyapi',
      endpoint: '/brave.search',
      input: { query: 'site:example.com' },
      query: { country: 'us' },
      timeoutMs: 5_000,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return json({
          runId: '01ANY',
          status: 'COMPLETED',
          output: { items: [] },
          providerResponse: { httpStatus: 200 },
          cost: { value: 0.00045, currency: 'USD' },
        });
      }) as unknown as typeof fetch,
    });

    expect(sentBody as unknown).toEqual({
      provider: 'anyapi',
      endpoint: '/brave.search',
      input: {
        body: { query: 'site:example.com' },
        queryParams: { country: 'us' },
      },
    });
  });

  test('polls an accepted asynchronous run until it is terminal', async () => {
    const calls: string[] = [];
    const responses = [
      json({ runId: '01ASYNC', status: 'READY' }, 202),
      json({ runId: '01ASYNC', status: 'RUNNING' }),
      json({
        runId: '01ASYNC',
        status: 'COMPLETED',
        output: { ok: true },
        providerResponse: { httpStatus: 200 },
        cost: { value: 0.009, currency: 'USD' },
      }),
    ];
    const result = await runMonidEndpoint({
      apiKey: 'monid_test_key',
      provider: 'context.dev',
      endpoint: '/web/extract',
      input: { url: 'https://example.com/' },
      timeoutMs: 60_000,
      sleep: async () => undefined,
      fetchImpl: (async (url: string | URL | Request) => {
        calls.push(String(url));
        return responses.shift()!;
      }) as unknown as typeof fetch,
    });

    expect(calls).toEqual([
      'https://api.monid.ai/v1/run',
      'https://api.monid.ai/v1/runs/01ASYNC',
      'https://api.monid.ai/v1/runs/01ASYNC',
    ]);
    expect(result.costUsd).toBe(0.009);
  });

  test('maps gateway and provider failures to stable codes', async () => {
    const run = (response: Response) =>
      failure(
        runMonidEndpoint({
          apiKey: 'monid_test_key',
          provider: 'dataforseo',
          endpoint: '/serp/google-organic',
          input: { keyword: 'clipforge' },
          timeoutMs: 5_000,
          fetchImpl: (async () => response) as unknown as typeof fetch,
        }),
      );

    expect(
      await run(
        json({ runId: '01B', status: 'BLOCKED', reason: 'workspace budget', controls: [] }),
      ),
    ).toBe('monid_run_blocked');
    // A synchronous run mirrors the provider status but is still a run record.
    expect(
      await run(
        json(
          {
            runId: '01P',
            status: 'COMPLETED',
            output: null,
            providerResponse: { httpStatus: 429 },
            cost: { value: 0, currency: 'USD' },
          },
          429,
        ),
      ),
    ).toBe('monid_provider_http_429');
    expect(await run(json({ error: 'insufficient balance' }, 402))).toBe(
      'monid_insufficient_balance',
    );
    expect(await run(json({ error: 'unauthorized' }, 401))).toBe('monid_unauthorized');
    expect(await run(json({ runId: '01F', status: 'FAILED' }))).toBe('monid_run_failed');
    expect(await run(new Response('<html>bad gateway</html>', { status: 502 }))).toBe(
      'monid_http_502',
    );
  });

  test('stops polling at its own wall-clock budget', async () => {
    expect(
      await failure(
        runMonidEndpoint({
          apiKey: 'monid_test_key',
          provider: 'context.dev',
          endpoint: '/web/extract',
          input: {},
          timeoutMs: 1_000,
          sleep: async () => undefined,
          fetchImpl: (async () =>
            json({ runId: '01SLOW', status: 'READY' }, 202)) as unknown as typeof fetch,
        }),
      ),
    ).toBe('monid_run_timed_out');
  });

  test('derives cost from billing or list price when the charged cost is absent', () => {
    expect(
      monidRunCostUsd({
        billing: { reportedCost: { value: 3_000, unit: 'MICRO_DOLLAR', currency: 'USD' } },
      }),
    ).toBe(0.003);
    expect(
      monidRunCostUsd({
        price: {
          type: 'PER_RESULT',
          amount: { value: 0.00012, currency: 'USD' },
          flatFee: { value: 0.012, currency: 'USD' },
        },
        billedUnits: 5,
      }),
    ).toBeCloseTo(0.0126, 10);
  });
});

describe('Monid offloaded output', () => {
  const offload = (link: string, contentType = 'application/json') => ({
    data: { download_link: link, content_type: contentType },
  });

  test('accepts only an https link on the Monid file host', () => {
    expect(offloadedOutputLink(offload('https://sfs.monid.ai/abc'))).toBe(
      'https://sfs.monid.ai/abc',
    );
    expect(offloadedOutputLink(offload('http://sfs.monid.ai/abc'))).toBeNull();
    expect(offloadedOutputLink(offload('https://evil.example/abc'))).toBeNull();
    expect(offloadedOutputLink(offload('https://sfs.monid.ai/abc', 'text/html'))).toBeNull();
    expect(offloadedOutputLink([{ items: [] }])).toBeNull();
  });

  test('a completed run with an offloaded output resolves to the downloaded JSON', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(String(url));
      if (String(url).startsWith('https://sfs.monid.ai/')) {
        return new Response(
          JSON.stringify([{ total_count: 1, items: [{ page: 'https://a.test/' }] }]),
          {
            status: 200,
          },
        );
      }
      return new Response(
        JSON.stringify({
          runId: 'run_offload',
          status: 'COMPLETED',
          providerResponse: { httpStatus: 200 },
          cost: { value: 0.0276 },
          output: offload('https://sfs.monid.ai/file'),
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;
    const result = await runMonidEndpoint({
      apiKey: 'k',
      provider: 'dataforseo',
      endpoint: '/backlinks/domain-pages',
      input: { target: 'a.test' },
      timeoutMs: 5_000,
      fetchImpl,
    });
    expect(result.output).toEqual([{ total_count: 1, items: [{ page: 'https://a.test/' }] }]);
    expect(result.costUsd).toBeCloseTo(0.0276, 6);
    expect(calls.some((url) => url.startsWith('https://sfs.monid.ai/'))).toBe(true);
  });

  test('an offloaded output on a foreign host is refused, not followed', async () => {
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          runId: 'run_offload',
          status: 'COMPLETED',
          output: offload('https://evil.example/file'),
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await expect(
      runMonidEndpoint({
        apiKey: 'k',
        provider: 'dataforseo',
        endpoint: '/backlinks/domain-pages',
        input: { target: 'a.test' },
        timeoutMs: 5_000,
        fetchImpl,
      }),
    ).rejects.toThrow('monid_output_offload_invalid');
  });
});
