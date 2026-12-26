import { describe, expect, test } from 'bun:test';

import {
  dataForSeoConfigured,
  DataForSeoError,
  inspectDomainLocale,
  inspectPublicSite,
  inspectSerps,
  readDataForSeoConfig,
  researchKeywordDemand,
} from './client';

const config = {
  enabled: true,
  login: 'local-test-login',
  password: 'local-test-password',
  runCostLimitUsd: 2,
  dayCostLimitUsd: 5,
};

function providerResponse(result: unknown, cost = 0.002): Response {
  return new Response(
    JSON.stringify({
      status_code: 20_000,
      tasks: [{ status_code: 20_000, cost, result: [result] }],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('DataForSEO client boundary', () => {
  test('is fail-closed and clamps the per-run spend ceiling to two dollars', () => {
    expect(
      readDataForSeoConfig({
        DATAFORSEO_ENABLED: '1',
        DATAFORSEO_LOGIN: 'login',
        DATAFORSEO_PASSWORD: 'password',
        DATAFORSEO_RUN_COST_LIMIT_USD: '50',
      } as NodeJS.ProcessEnv).runCostLimitUsd,
    ).toBe(2);
    expect(
      inspectPublicSite({
        url: 'https://example.com/',
        config: { ...config, enabled: false },
        fetchImpl: (async () => {
          throw new Error('must not call provider');
        }) as unknown as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(DataForSeoError);
  });

  test('reduces public page parsing to bounded content and links', async () => {
    const result = await inspectPublicSite({
      url: 'https://example.com/',
      config,
      fetchImpl: (async () =>
        providerResponse({
          url: 'https://example.com/',
          meta: { title: 'Example', description: 'A useful SaaS.' },
          page_content: {
            header: { text: 'Grow qualified demand.' },
            main_topic: { language: 'de-DE' },
            links: [{ anchor_text: 'Pricing', url: 'https://example.com/pricing' }],
          },
        })) as unknown as typeof fetch,
    });
    expect(result).toMatchObject({
      provider: 'dataforseo',
      title: 'Example',
      content: 'Grow qualified demand.',
      detectedLocale: 'de-DE',
      costUsd: 0.002,
    });
    expect(result.links).toEqual([{ text: 'Pricing', url: 'https://example.com/pricing' }]);
  });

  test('detects the domain country and content language without inventing missing values', async () => {
    const detected = await inspectDomainLocale({
      domain: 'example.de',
      config,
      fetchImpl: (async () =>
        providerResponse(
          {
            country_iso_code: 'DE',
            language_code: 'en',
            content_language_code: 'de',
          },
          0.012,
        )) as unknown as typeof fetch,
    });
    expect(detected).toEqual({
      provider: 'dataforseo',
      endpoint: 'domain_analytics/technologies/domain_technologies/live',
      costUsd: 0.012,
      countryCode: 'DE',
      languageCode: 'de',
    });
  });

  test('normalizes keyword demand and current organic SERPs', async () => {
    const demand = await researchKeywordDemand({
      seeds: ['seo employee'],
      locationName: 'United States',
      languageName: 'English',
      limit: 10,
      config,
      fetchImpl: (async () =>
        providerResponse({
          items: [
            {
              keyword_data: {
                keyword: 'seo employee',
                keyword_info: { search_volume: 320, cpc: 4.2, competition: 0.55 },
                search_intent_info: { main_intent: 'commercial' },
              },
            },
          ],
        })) as unknown as typeof fetch,
    });
    expect(demand.rows[0]).toMatchObject({
      keyword: 'seo employee',
      searchVolume: 320,
      intent: 'commercial',
    });

    const serp = await inspectSerps({
      keywords: ['seo employee'],
      locationName: 'United States',
      languageName: 'English',
      config,
      fetchImpl: (async () =>
        providerResponse({
          items: [
            {
              type: 'organic',
              rank_absolute: 1,
              title: 'SEO Employee',
              url: 'https://competitor.example/seo',
              domain: 'competitor.example',
              description: 'A current result.',
            },
          ],
        })) as unknown as typeof fetch,
    });
    expect(serp.results[0]?.items[0]).toMatchObject({ rank: 1, domain: 'competitor.example' });
  });

  describe('through the Monid gateway', () => {
    const monidConfig = {
      ...config,
      login: null,
      password: null,
      gateway: 'monid' as const,
      monidApiKey: 'monid_test_key',
    };

    function monidRun(output: unknown, runId: string, cost: number): Response {
      return new Response(
        JSON.stringify({
          runId,
          status: 'COMPLETED',
          output,
          providerResponse: { httpStatus: 200 },
          cost: { value: cost, currency: 'USD' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    test('is configured by the Monid key alone and defaults to the direct path', () => {
      expect(dataForSeoConfigured(monidConfig)).toBe(true);
      expect(dataForSeoConfigured({ ...monidConfig, monidApiKey: null })).toBe(false);
      expect(dataForSeoConfigured({ ...monidConfig, gateway: 'direct' })).toBe(false);
      const env = {
        DATAFORSEO_ENABLED: '1',
        DATAFORSEO_LOGIN: 'login',
        DATAFORSEO_PASSWORD: 'password',
      } as NodeJS.ProcessEnv;
      expect(readDataForSeoConfig(env).gateway).toBe('direct');
      expect(
        readDataForSeoConfig({ ...env, DATAFORSEO_GATEWAY: 'monid', MONID_API_KEY: 'k' }),
      ).toMatchObject({ gateway: 'monid', monidApiKey: 'k' });
    });

    test('maps the v3 endpoints, reads the seeds themselves, and settles both costs', async () => {
      const bodies: Array<Record<string, unknown>> = [];
      const demand = await researchKeywordDemand({
        seeds: ['clipforge maker'],
        locationName: 'United States',
        languageName: 'English',
        limit: 3,
        config: monidConfig,
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          bodies.push(body);
          // Monid returns the v3 task's result array unchanged.
          if (body.endpoint === '/labs/keyword-overview') {
            return monidRun(
              [
                {
                  items: [
                    {
                      keyword: 'clipforge maker',
                      keyword_info: { search_volume: 1000, cpc: 0.5, competition: 0.2 },
                      search_intent_info: { main_intent: 'commercial' },
                    },
                  ],
                },
              ],
              '01KO',
              0.01212,
            );
          }
          return monidRun(
            [
              {
                items: [
                  {
                    keyword: 'clipforge models',
                    keyword_info: { search_volume: 480, cpc: null, competition: 0 },
                    search_intent_info: { main_intent: 'informational' },
                  },
                ],
              },
            ],
            '01KI',
            0.01236,
          );
        }) as unknown as typeof fetch,
      });

      expect(bodies).toEqual([
        {
          provider: 'dataforseo',
          endpoint: '/labs/keyword-ideas',
          input: {
            keywords: ['clipforge maker'],
            location_name: 'United States',
            language_name: 'English',
            limit: 3,
          },
        },
        {
          provider: 'dataforseo',
          endpoint: '/labs/keyword-overview',
          input: {
            keywords: ['clipforge maker'],
            location_name: 'United States',
            language_name: 'English',
          },
        },
      ]);
      expect(demand).toMatchObject({
        provider: 'dataforseo',
        endpoint: 'dataforseo_labs/google/keyword_ideas/live',
        gateway: { name: 'monid', runIds: ['01KI', '01KO'] },
        seedCoverage: [{ keyword: 'clipforge maker', status: 'measured' }],
      });
      expect(demand.costUsd).toBeCloseTo(0.02448, 8);
      // The seed's own row comes first, then the ideas.
      expect(demand.rows.map((row) => [row.keyword, row.searchVolume])).toEqual([
        ['clipforge maker', 1000],
        ['clipforge models', 480],
      ]);
    });

    test('a seed without volume is no_data, and a failed seed read keeps the ideas', async () => {
      const ideas = [
        {
          items: [
            {
              keyword: 'ai image generator',
              keyword_info: { search_volume: 90_000, cpc: 1, competition: 1 },
            },
          ],
        },
      ];
      // Google hides adult terms: the overview returns the seed with no volume.
      const hidden = await researchKeywordDemand({
        seeds: ['nsfw ai api', 'openai compatible api'],
        locationName: 'United States',
        languageName: 'English',
        limit: 3,
        config: monidConfig,
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          if (body.endpoint === '/labs/keyword-overview') {
            return monidRun(
              [
                {
                  items: [
                    { keyword: 'nsfw ai api', keyword_info: { search_volume: null } },
                    { keyword: 'openai compatible api', keyword_info: { search_volume: 390 } },
                  ],
                },
              ],
              '01KO',
              0.0124,
            );
          }
          return monidRun(ideas, '01KI', 0.0124);
        }) as unknown as typeof fetch,
      });
      expect(hidden.seedCoverage).toEqual([
        { keyword: 'nsfw ai api', status: 'no_data' },
        { keyword: 'openai compatible api', status: 'measured' },
      ]);
      expect(hidden.rows.map((row) => row.keyword)).toEqual([
        'openai compatible api',
        'ai image generator',
      ]);

      const failed = await researchKeywordDemand({
        seeds: ['nsfw ai api'],
        locationName: 'United States',
        languageName: 'English',
        limit: 3,
        config: monidConfig,
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          if (body.endpoint === '/labs/keyword-overview') {
            return new Response('upstream down', { status: 502 });
          }
          return monidRun(ideas, '01KI', 0.0124);
        }) as unknown as typeof fetch,
      });
      expect(failed.seedCoverage).toEqual([{ keyword: 'nsfw ai api', status: 'unavailable' }]);
      expect(failed.rows.map((row) => row.keyword)).toEqual(['ai image generator']);
      expect(failed.costUsd).toBeCloseTo(0.0124, 8);
    });

    test('keeps one run receipt per SERP call and sums their cost', async () => {
      let call = 0;
      const serp = await inspectSerps({
        keywords: ['clipforge', 'clipforge models'],
        locationName: 'United States',
        languageName: 'English',
        config: monidConfig,
        fetchImpl: (async () => {
          call += 1;
          return monidRun(
            [
              {
                items: [
                  {
                    type: 'organic',
                    rank_absolute: 1,
                    title: 'Result',
                    url: 'https://example.com/',
                    domain: 'example.com',
                  },
                ],
              },
            ],
            `01SERP${call}`,
            0.002,
          );
        }) as unknown as typeof fetch,
      });

      expect(serp.costUsd).toBeCloseTo(0.004, 10);
      expect(serp.gateway).toEqual({ name: 'monid', runIds: ['01SERP1', '01SERP2'] });
      expect(serp.results.map((result) => result.items.length)).toEqual([1, 1]);
    });

    test('surfaces gateway failures under the DataForSEO error vocabulary', async () => {
      let code: string | null = null;
      try {
        await inspectDomainLocale({
          domain: 'example.com',
          config: monidConfig,
          fetchImpl: (async () =>
            new Response(JSON.stringify({ error: 'insufficient balance' }), {
              status: 402,
            })) as unknown as typeof fetch,
        });
      } catch (error) {
        if (error instanceof DataForSeoError) code = error.code;
      }
      expect(code).toBe('dataforseo_monid_insufficient_balance');
    });
  });
});
