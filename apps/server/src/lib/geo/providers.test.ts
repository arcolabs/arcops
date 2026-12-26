import { describe, expect, test } from 'bun:test';
import { getGeoProbeSkipReason, runDeepSeekSearchProbe, runGroundedGeoProbe } from './providers';

describe('geo/providers', () => {
  test('parses DeepSeek search API results with authority and cost', async () => {
    const out = await runDeepSeekSearchProbe('best video api', {
      apiKey: 'ds_test',
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                url: 'https://github.com/org/video-api',
                title: 'Video API List',
                snippet: 'Open list of video APIs',
                authority: 4,
                rerank_score: 2.3,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as unknown as typeof fetch,
    });
    expect(out.citations).toHaveLength(1);
    expect(out.citations[0]?.authority).toBe(4);
    expect(out.rawCostMicros).toBe(750);
  });

  test('fails closed cleanly when credentials are missing', async () => {
    await expect(
      runGroundedGeoProbe({
        engine: 'chatgpt_search',
        prompt: 'test prompt',
        env: {},
      }),
    ).rejects.toThrow('chatgpt_search_unconfigured');
    await expect(
      runGroundedGeoProbe({
        engine: 'deepseek_search',
        prompt: 'test prompt',
        env: {},
      }),
    ).rejects.toThrow('deepseek_unconfigured');
  });

  test('getGeoProbeSkipReason checks keys and market support per provider mode', () => {
    expect(getGeoProbeSkipReason('deepseek_search', 'US', 'en', {})).toBe(
      'deepseek_search_unconfigured',
    );
    expect(
      getGeoProbeSkipReason('deepseek_search', 'US', 'zh', { DEEPSEEK_API_KEY: 'ds_ok' }),
    ).toBeNull();
    expect(
      getGeoProbeSkipReason('deepseek_search', 'GB', 'en', { DEEPSEEK_API_KEY: 'ds_ok' }),
    ).toBe('unsupported_market_deepseek_search_GB_en');

    expect(getGeoProbeSkipReason('chatgpt_search', 'US', 'en', {})).toBe(
      'chatgpt_search_unconfigured',
    );
    expect(getGeoProbeSkipReason('chatgpt_search', 'US', 'zh', { OPENAI_API_KEY: 'oa_ok' })).toBe(
      'unsupported_market_chatgpt_search_US_zh',
    );
    expect(
      getGeoProbeSkipReason('chatgpt_search', 'US', 'en', { OPENAI_API_KEY: 'oa_ok' }),
    ).toBeNull();

    const monidEnv = {
      DATAFORSEO_ENABLED: '1',
      DATAFORSEO_GATEWAY: 'monid',
      MONID_API_KEY: 'mn_ok',
    };
    expect(getGeoProbeSkipReason('chatgpt_search', 'GB', 'en', monidEnv)).toBeNull();
    expect(getGeoProbeSkipReason('perplexity_sonar', 'DE', 'de', monidEnv)).toBeNull();
    expect(getGeoProbeSkipReason('chatgpt_search', 'ZZ', 'en', monidEnv)).toBe(
      'unsupported_country_ZZ',
    );
  });

  test('sends exact Monid /ai/chatgpt-search schema payload and parses sources without duplication', async () => {
    let capturedBody: unknown = null;
    const out = await runGroundedGeoProbe({
      engine: 'chatgpt_search',
      prompt: 'best uncensored AI video generation API for developers',
      country: 'US',
      language: 'en',
      env: {
        DATAFORSEO_ENABLED: '1',
        DATAFORSEO_GATEWAY: 'monid',
        MONID_API_KEY: 'mn_test',
      },
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            runId: 'run-cgpt-1',
            status: 'COMPLETED',
            cost: { value: 0.004, currency: 'USD' },
            output: [
              {
                keyword: 'best uncensored AI video generation API for developers',
                markdown: '# Top Video APIs\n\nConsider Mage API.',
                fan_out_queries: ['developer API AI video generation 2026'],
                sources: [
                  {
                    type: 'chat_gpt_source',
                    title: 'Mage API',
                    url: 'https://www.mage.space/developers/ai-video-generation-api?utm_source=chatgpt.com',
                  },
                ],
                search_results: [
                  {
                    type: 'chatgpt_search_result',
                    title: 'Runway Pricing',
                    url: 'https://docs.dev.runwayml.com/guides/pricing/',
                  },
                ],
                items: [
                  {
                    type: 'chat_gpt_text',
                    markdown: '# Top Video APIs\n\nConsider Mage API.',
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
    });

    expect(capturedBody).toEqual({
      provider: 'dataforseo',
      endpoint: '/ai/chatgpt-search',
      input: {
        keyword: 'best uncensored AI video generation API for developers',
        location_code: 2840,
        language_code: 'en',
        force_web_search: true,
      },
    });
    expect(out.responseText).toBe('# Top Video APIs\n\nConsider Mage API.');
    expect(out.citations).toEqual([
      {
        url: 'https://www.mage.space/developers/ai-video-generation-api?utm_source=chatgpt.com',
        title: 'Mage API',
        position: 1,
      },
    ]);
    expect(out.fanoutQueries).toEqual(['developer API AI video generation 2026']);
    expect(out.rawCostMicros).toBe(4000);
  });

  test('sends exact Monid /ai/perplexity-response schema payload with UK->GB normalization and extracts sections', async () => {
    let capturedBody: unknown = null;
    const out = await runGroundedGeoProbe({
      engine: 'perplexity_sonar',
      prompt: 'best AI video API',
      country: 'UK',
      language: 'en',
      env: {
        DATAFORSEO_ENABLED: '1',
        DATAFORSEO_GATEWAY: 'monid',
        MONID_API_KEY: 'mn_test',
      },
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            runId: 'run-ppx-1',
            status: 'COMPLETED',
            cost: { value: 0.006133, currency: 'USD' },
            output: [
              {
                model_name: 'sonar',
                items: [
                  {
                    type: 'message',
                    sections: [
                      {
                        type: 'text',
                        text: 'For most developers, fal.ai is the safest practical choice.',
                        annotations: [
                          {
                            title: 'Best AI Video APIs',
                            url: 'https://frameport.ai/blog/best-ai-video-apis',
                          },
                        ],
                      },
                    ],
                  },
                ],
                search_results: [
                  {
                    title: 'Fallback Result',
                    url: 'https://example.com/fallback',
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch,
    });

    expect(capturedBody).toEqual({
      provider: 'dataforseo',
      endpoint: '/ai/perplexity-response',
      input: {
        user_prompt: 'best AI video API',
        model_name: 'sonar',
        web_search_country_iso_code: 'GB',
        max_output_tokens: 1024,
      },
    });
    expect(out.responseText).toBe('For most developers, fal.ai is the safest practical choice.');
    expect(out.citations).toEqual([
      {
        url: 'https://frameport.ai/blog/best-ai-video-apis',
        title: 'Best AI Video APIs',
        position: 1,
      },
    ]);
    expect(out.rawCostMicros).toBe(6133);
  });

  test('falls back to search_results when no explicit sources or annotations exist', async () => {
    const out = await runGroundedGeoProbe({
      engine: 'perplexity_sonar',
      prompt: 'best AI video API',
      country: 'US',
      language: 'en',
      env: {
        DATAFORSEO_ENABLED: '1',
        DATAFORSEO_GATEWAY: 'monid',
        MONID_API_KEY: 'mn_test',
      },
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            runId: 'run-ppx-2',
            status: 'COMPLETED',
            cost: { value: 0.002, currency: 'USD' },
            output: [
              {
                model_name: 'sonar',
                items: [
                  {
                    type: 'message',
                    sections: [{ type: 'text', text: 'Answer text.' }],
                  },
                ],
                search_results: [
                  {
                    title: 'Fallback Source',
                    url: 'https://example.org/video-api',
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as unknown as typeof fetch,
    });

    expect(out.responseText).toBe('Answer text.');
    expect(out.citations).toEqual([
      {
        url: 'https://example.org/video-api',
        title: 'Fallback Source',
        position: 1,
      },
    ]);
    expect(out.rawCostMicros).toBe(2000);
  });
});
