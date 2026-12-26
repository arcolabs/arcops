import { describe, expect, it } from 'bun:test';

process.env.DATABASE_URL ||= 'postgres://postgres:postgres@127.0.0.1:5432/arcops';
process.env.ENCRYPTION_KEY ||= 'a'.repeat(64);

const { inspectGscUrl } = await import('./gsc-url-inspection');
const { GscProviderError } = await import('./gsc-reauthorization');

type CapturedRequest = { url: string; init?: RequestInit };

function mockFetch(
  status: number,
  body: unknown,
): {
  fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
  captured: CapturedRequest;
} {
  const captured: CapturedRequest = { url: '' };
  const fetchImpl = async (input: string, init?: RequestInit) => {
    captured.url = input;
    captured.init = init;
    const response =
      typeof body === 'string'
        ? new Response(body, { status })
        : new Response(JSON.stringify(body), {
            status,
            headers: { 'content-type': 'application/json' },
          });
    return response;
  };
  return { fetchImpl, captured };
}

async function expectProviderError(
  promise: Promise<unknown>,
  code: 'credential_invalid' | 'provider_request_failed',
) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(GscProviderError);
    expect((error as InstanceType<typeof GscProviderError>).code).toBe(code);
    // Provider response text must never leak into the error.
    expect(String((error as Error).message)).toBe(code);
    return;
  }
  expect.unreachable(`expected GscProviderError('${code}')`);
}

describe('inspectGscUrl', () => {
  it('posts the inspection request with the right URL, method, headers, and body', async () => {
    const { fetchImpl, captured } = mockFetch(200, {
      inspectionResult: { indexStatusResult: { verdict: 'PASS' } },
    });
    await inspectGscUrl(
      {
        accessToken: 'token-1',
        siteUrl: 'sc-domain:example.com',
        inspectionUrl: 'https://example.com/new-page',
      },
      { fetchImpl },
    );
    expect(captured.url).toBe(
      'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect',
    );
    expect(captured.init?.method).toBe('POST');
    const headers = captured.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer token-1');
    expect(headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(captured.init?.body))).toEqual({
      inspectionUrl: 'https://example.com/new-page',
      siteUrl: 'sc-domain:example.com',
    });
    expect(captured.init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('maps a PASS index status result to the contract shape', async () => {
    const { fetchImpl } = mockFetch(200, {
      inspectionResult: {
        indexStatusResult: {
          verdict: 'PASS',
          coverageState: 'Submitted and indexed',
          indexingState: 'INDEXING_ALLOWED',
          pageFetchState: 'SUCCESSFUL',
          lastCrawlTime: '2026-09-30T12:34:56Z',
          googleCanonical: 'https://example.com/new-page',
        },
      },
    });
    const result = await inspectGscUrl(
      {
        accessToken: 'token-1',
        siteUrl: 'https://example.com/',
        inspectionUrl: 'https://example.com/new-page',
      },
      { fetchImpl },
    );
    expect(result).toEqual({
      verdict: 'PASS',
      coverageState: 'Submitted and indexed',
      indexingState: 'INDEXING_ALLOWED',
      pageFetchState: 'SUCCESSFUL',
      lastCrawlTime: '2026-09-30T12:34:56.000Z',
      googleCanonical: 'https://example.com/new-page',
    });
  });

  it('treats a 200 without indexStatusResult as a valid unknown result', async () => {
    const { fetchImpl } = mockFetch(200, { inspectionResult: {} });
    const result = await inspectGscUrl(
      {
        accessToken: 'token-1',
        siteUrl: 'https://example.com/',
        inspectionUrl: 'https://example.com/new-page',
      },
      { fetchImpl },
    );
    expect(result).toEqual({
      verdict: null,
      coverageState: null,
      indexingState: null,
      pageFetchState: null,
      lastCrawlTime: null,
      googleCanonical: null,
    });
  });

  it('maps 401 and 403 to credential_invalid without provider text', async () => {
    for (const status of [401, 403]) {
      const { fetchImpl } = mockFetch(status, { error: 'account detail that must not leak' });
      await expectProviderError(
        inspectGscUrl(
          {
            accessToken: 'token-1',
            siteUrl: 'https://example.com/',
            inspectionUrl: 'https://example.com/new-page',
          },
          { fetchImpl },
        ),
        'credential_invalid',
      );
    }
  });

  it('maps other non-2xx responses to provider_request_failed', async () => {
    const { fetchImpl } = mockFetch(500, { error: 'internal detail that must not leak' });
    await expectProviderError(
      inspectGscUrl(
        {
          accessToken: 'token-1',
          siteUrl: 'https://example.com/',
          inspectionUrl: 'https://example.com/new-page',
        },
        { fetchImpl },
      ),
      'provider_request_failed',
    );
  });

  it('maps a garbage JSON body to provider_request_failed', async () => {
    const { fetchImpl } = mockFetch(200, 'this is not json');
    await expectProviderError(
      inspectGscUrl(
        {
          accessToken: 'token-1',
          siteUrl: 'https://example.com/',
          inspectionUrl: 'https://example.com/new-page',
        },
        { fetchImpl },
      ),
      'provider_request_failed',
    );
  });

  it('truncates oversized provider strings to the display-safe bound', async () => {
    const { fetchImpl } = mockFetch(200, {
      inspectionResult: {
        indexStatusResult: {
          verdict: 'NEUTRAL',
          coverageState: `Indexed, though blocked by ${'x'.repeat(500)}`,
          indexingState: 'INDEXING_ALLOWED',
          pageFetchState: 'SUCCESSFUL',
          lastCrawlTime: '2026-09-30T12:34:56Z',
          googleCanonical: `https://example.com/${'y'.repeat(500)}`,
        },
      },
    });
    const result = await inspectGscUrl(
      {
        accessToken: 'token-1',
        siteUrl: 'https://example.com/',
        inspectionUrl: 'https://example.com/new-page',
      },
      { fetchImpl },
    );
    expect(result.coverageState).toHaveLength(300);
    expect(result.coverageState?.startsWith('Indexed, though blocked by')).toBe(true);
    expect(result.googleCanonical).toHaveLength(300);
    expect(result.verdict).toBe('NEUTRAL');
  });

  it('nulls an unparseable lastCrawlTime and keeps a valid one as ISO', async () => {
    const { fetchImpl } = mockFetch(200, {
      inspectionResult: {
        indexStatusResult: { verdict: 'FAIL', lastCrawlTime: 'not a date at all' },
      },
    });
    const result = await inspectGscUrl(
      {
        accessToken: 'token-1',
        siteUrl: 'https://example.com/',
        inspectionUrl: 'https://example.com/new-page',
      },
      { fetchImpl },
    );
    expect(result.lastCrawlTime).toBeNull();

    const { fetchImpl: validFetch } = mockFetch(200, {
      inspectionResult: {
        indexStatusResult: { verdict: 'FAIL', lastCrawlTime: '2026-09-30' },
      },
    });
    const valid = await inspectGscUrl(
      {
        accessToken: 'token-1',
        siteUrl: 'https://example.com/',
        inspectionUrl: 'https://example.com/new-page',
      },
      { fetchImpl: validFetch },
    );
    expect(valid.lastCrawlTime).toBe('2026-09-30T00:00:00.000Z');
  });
});
