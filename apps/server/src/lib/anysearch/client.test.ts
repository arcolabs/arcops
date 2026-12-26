import { describe, expect, test } from 'bun:test';

import { AnySearchError, readAnySearchConfig, researchMarketContext } from './client';

describe('AnySearch market Context boundary', () => {
  test('supports anonymous access by default and an explicit kill switch', () => {
    expect(readAnySearchConfig({} as NodeJS.ProcessEnv)).toEqual({ enabled: true, apiKey: null });
    expect(readAnySearchConfig({ ANYSEARCH_ENABLED: '0' } as NodeJS.ProcessEnv)).toEqual({
      enabled: false,
      apiKey: null,
    });
    expect(
      researchMarketContext({
        queries: ['SaaS SEO alternatives', 'SaaS founder SEO jobs'],
        maxResults: 3,
        config: { enabled: false, apiKey: null },
        fetchImpl: (async () => {
          throw new Error('must not call provider');
        }) as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(AnySearchError);
  });

  test('uses bounded batch_search objects and returns only text content', async () => {
    let requestBody: Record<string, unknown> | null = null;
    const result = await researchMarketContext({
      queries: ['SaaS SEO alternatives', 'SaaS founder SEO jobs'],
      maxResults: 2,
      config: { enabled: true, apiKey: null },
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              content: [
                { type: 'text', text: 'Founders compare agencies, freelancers, and automation.' },
                { type: 'image', text: 'ignored' },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
    });

    expect(requestBody).toMatchObject({
      method: 'tools/call',
      params: {
        name: 'batch_search',
        arguments: {
          queries: [
            { query: 'SaaS SEO alternatives', max_results: 2 },
            { query: 'SaaS founder SEO jobs', max_results: 2 },
          ],
        },
      },
    });
    expect(result.content).toBe('Founders compare agencies, freelancers, and automation.');
  });
});
