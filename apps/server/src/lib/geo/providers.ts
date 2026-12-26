import { createHash } from 'node:crypto';
import { dataForSeoConfigured, readDataForSeoConfig } from '@/lib/dataforseo/client';
import { runMonidEndpoint } from '@/lib/monid/client';
import type { RawProviderObservation } from './extract';

export type GeoProbeEngine = 'chatgpt_search' | 'perplexity_sonar' | 'deepseek_search';

export const SUPPORTED_PROBE_ENGINES: readonly GeoProbeEngine[] = [
  'chatgpt_search',
  'perplexity_sonar',
  'deepseek_search',
] as const;

export const ENGINE_ESTIMATED_RAW_COST_USD: Record<GeoProbeEngine, number> = {
  chatgpt_search: 0.011,
  perplexity_sonar: 0.006,
  deepseek_search: 0.00075,
};

const PROVIDER_TIMEOUT_MS = 75_000;

export class GeoProviderError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = 'GeoProviderError';
  }
}

export function isGeoEngineConfigured(
  engine: GeoProbeEngine,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const dfsCfg = readDataForSeoConfig(env);
  const hasMonidDfs = dfsCfg.enabled && dfsCfg.gateway === 'monid' && dataForSeoConfigured(dfsCfg);
  if (engine === 'chatgpt_search') return hasMonidDfs || Boolean(env.OPENAI_API_KEY?.trim());
  if (engine === 'perplexity_sonar') {
    return hasMonidDfs || Boolean(env.PERPLEXITY_API_KEY?.trim());
  }
  if (engine === 'deepseek_search') return Boolean(env.DEEPSEEK_API_KEY?.trim());
  return false;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseDataForSeoAiResponse(output: unknown): {
  text: string;
  citations: RawProviderObservation['citations'];
  fanoutQueries: string[];
} {
  const root = asRecord(output);
  const items = Array.isArray(output)
    ? output
    : Array.isArray(root?.result)
      ? (root.result as unknown[])
      : Array.isArray(root?.data)
        ? (root.data as unknown[])
        : root
          ? [root]
          : [];

  const textParts: string[] = [];
  const citations: RawProviderObservation['citations'] = [];
  const fanoutQueries: string[] = [];

  const pushUrl = (u: unknown, title?: unknown, pos?: number) => {
    if (typeof u === 'string' && /^https?:\/\//i.test(u)) {
      citations.push({
        url: u,
        title: typeof title === 'string' ? title : null,
        position: pos ?? citations.length + 1,
      });
    }
  };

  for (const rawItem of items) {
    const item = asRecord(rawItem);
    if (!item) continue;

    let hasTopLevelText = false;
    for (const candidate of [item.markdown, item.answer, item.text]) {
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        textParts.push(candidate);
        hasTopLevelText = true;
        break;
      }
    }

    if (Array.isArray(item.fan_out_queries)) {
      for (const q of item.fan_out_queries) {
        if (typeof q === 'string') fanoutQueries.push(q);
      }
    }

    const citationsBeforeItem = citations.length;
    if (Array.isArray(item.sources)) {
      for (const s of item.sources) {
        const sr = asRecord(s);
        if (sr)
          pushUrl(sr.url, sr.title, typeof sr.position === 'number' ? sr.position : undefined);
      }
    }
    if (Array.isArray(item.citations)) {
      for (const c of item.citations) {
        if (typeof c === 'string') pushUrl(c);
        else {
          const cr = asRecord(c);
          if (cr) pushUrl(cr.url, cr.title);
        }
      }
    }
    if (Array.isArray(item.items)) {
      for (const sub of item.items) {
        const sr = asRecord(sub);
        if (!sr) continue;
        if (!hasTopLevelText) {
          if (typeof sr.text === 'string' && sr.text.trim().length > 0) textParts.push(sr.text);
          else if (typeof sr.markdown === 'string' && sr.markdown.trim().length > 0) {
            textParts.push(sr.markdown);
          }
        }
        if (Array.isArray(sr.sources)) {
          for (const src of sr.sources) {
            const obj = asRecord(src);
            if (obj) pushUrl(obj.url, obj.title);
          }
        }
        if (Array.isArray(sr.annotations)) {
          for (const ann of sr.annotations) {
            const obj = asRecord(ann);
            if (obj) pushUrl(obj.url, obj.title);
          }
        }
        if (Array.isArray(sr.sections)) {
          for (const section of sr.sections) {
            const sec = asRecord(section);
            if (!sec) continue;
            if (!hasTopLevelText && typeof sec.text === 'string' && sec.text.trim().length > 0) {
              textParts.push(sec.text);
            }
            if (Array.isArray(sec.annotations)) {
              for (const ann of sec.annotations) {
                const obj = asRecord(ann);
                if (obj) pushUrl(obj.url, obj.title);
              }
            }
          }
        }
        pushUrl(sr.url, sr.title);
      }
    }
    if (citations.length === citationsBeforeItem && Array.isArray(item.search_results)) {
      for (const srRaw of item.search_results) {
        const sr = asRecord(srRaw);
        if (sr) {
          pushUrl(sr.url, sr.title, typeof sr.position === 'number' ? sr.position : undefined);
        }
      }
    }
  }

  return { text: textParts.join('\n\n'), citations, fanoutQueries };
}

export async function runDeepSeekSearchProbe(
  prompt: string,
  opts: {
    apiKey?: string | null;
    count?: number;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<RawProviderObservation> {
  const apiKey = opts.apiKey ?? process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) throw new GeoProviderError('deepseek_unconfigured');
  const fetchImpl = opts.fetchImpl ?? fetch;

  let res: Response;
  try {
    res = await fetchImpl('https://api.deepseek.com/v1/tools/search', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        query: prompt.slice(0, 400),
        count: Math.min(Math.max(opts.count ?? 20, 5), 50),
      }),
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
  } catch {
    throw new GeoProviderError('deepseek_unreachable');
  }

  if (!res.ok) throw new GeoProviderError(`deepseek_http_${res.status}`);
  const json = (await res.json()) as {
    results?: Array<{
      url?: string;
      title?: string;
      snippet?: string;
      authority?: number;
      rerank_score?: number;
    }>;
  };
  const results = Array.isArray(json.results) ? json.results : [];
  const citations: RawProviderObservation['citations'] = [];
  const lines: string[] = [];

  for (const [idx, r] of results.entries()) {
    if (!r.url) continue;
    citations.push({
      url: r.url,
      title: r.title ?? null,
      position: idx + 1,
      authority: typeof r.authority === 'number' ? r.authority : null,
      rerankScore: typeof r.rerank_score === 'number' ? r.rerank_score : null,
    });
    if (r.title || r.snippet) {
      lines.push(`${idx + 1}. ${r.title ?? r.url} — ${r.snippet ?? ''}`.trim());
    }
  }

  // DeepSeek bills $0.75 / 1k non-empty search calls ($0.00075).
  const rawCostMicros = results.length > 0 ? 750 : 0;
  return {
    responseText: lines.join('\n'),
    citations,
    fanoutQueries: [],
    rawCostMicros,
  };
}

async function runDirectOpenAiSearchProbe(
  prompt: string,
  apiKey: string,
  fetchImpl: typeof fetch,
): Promise<RawProviderObservation> {
  let res: Response;
  try {
    res = await fetchImpl('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        tools: [{ type: 'web_search_preview' }],
        input: prompt,
      }),
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
  } catch {
    throw new GeoProviderError('openai_unreachable');
  }
  if (!res.ok) throw new GeoProviderError(`openai_http_${res.status}`);
  const json = (await res.json()) as {
    output_text?: string;
    output?: Array<{
      type?: string;
      content?: Array<{
        type?: string;
        text?: string;
        annotations?: Array<{ type?: string; url?: string; title?: string }>;
      }>;
    }>;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
    };
  };
  const textParts: string[] = [];
  const citations: RawProviderObservation['citations'] = [];
  let webSearchCalls = 0;
  if (typeof json.output_text === 'string') textParts.push(json.output_text);
  for (const out of json.output ?? []) {
    if (out.type === 'web_search_call') webSearchCalls += 1;
    for (const part of out.content ?? []) {
      if (typeof part.text === 'string' && textParts.length === 0) textParts.push(part.text);
      for (const ann of part.annotations ?? []) {
        if (ann.type === 'url_citation' && ann.url) {
          citations.push({
            url: ann.url,
            title: ann.title ?? null,
            position: citations.length + 1,
          });
        }
      }
    }
  }
  const hasUsage =
    typeof json.usage?.input_tokens === 'number' || typeof json.usage?.output_tokens === 'number';
  const rawCostMicros = hasUsage
    ? Math.round(
        (json.usage?.input_tokens ?? 0) * 0.15 +
          (json.usage?.output_tokens ?? 0) * 0.6 +
          webSearchCalls * 25_000,
      )
    : undefined;
  return {
    responseText: textParts.join('\n\n'),
    citations,
    fanoutQueries: [],
    rawCostMicros,
  };
}

async function runDirectPerplexityProbe(
  prompt: string,
  apiKey: string,
  fetchImpl: typeof fetch,
): Promise<RawProviderObservation> {
  let res: Response;
  try {
    res = await fetchImpl('https://api.perplexity.ai/chat/completions', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'sonar',
        messages: [{ role: 'user', content: prompt }],
      }),
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
  } catch {
    throw new GeoProviderError('perplexity_unreachable');
  }
  if (!res.ok) throw new GeoProviderError(`perplexity_http_${res.status}`);
  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    citations?: string[];
    search_results?: Array<{ url?: string; title?: string }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      cost?: { total_cost?: number };
    };
  };
  const text = json.choices?.[0]?.message?.content ?? '';
  const citations: RawProviderObservation['citations'] = [];
  if (Array.isArray(json.search_results) && json.search_results.length > 0) {
    for (const [idx, s] of json.search_results.entries()) {
      if (s.url) citations.push({ url: s.url, title: s.title ?? null, position: idx + 1 });
    }
  } else if (Array.isArray(json.citations)) {
    for (const [idx, url] of json.citations.entries()) {
      if (typeof url === 'string') citations.push({ url, position: idx + 1 });
    }
  }
  const reportedTotal = json.usage?.cost?.total_cost;
  const hasTokens =
    typeof json.usage?.prompt_tokens === 'number' ||
    typeof json.usage?.completion_tokens === 'number';
  const rawCostMicros =
    typeof reportedTotal === 'number' && Number.isFinite(reportedTotal) && reportedTotal >= 0
      ? Math.round(reportedTotal * 1_000_000)
      : hasTokens
        ? Math.round(
            (json.usage?.prompt_tokens ?? 0) * 1 + (json.usage?.completion_tokens ?? 0) * 1 + 5_000,
          )
        : undefined;
  return {
    responseText: text,
    citations,
    fanoutQueries: [],
    rawCostMicros,
  };
}

const COUNTRY_TO_LOCATION_CODE: Record<string, number> = {
  US: 2840,
  GB: 2826,
  UK: 2826,
  CA: 2124,
  AU: 2036,
  DE: 2276,
  FR: 2250,
  ES: 2724,
  BR: 2076,
  JP: 2392,
  CN: 2156,
  SG: 2702,
  IN: 2356,
  NL: 2528,
  IT: 2380,
};

function resolveLocationCode(country?: string): number {
  const key = (country ?? 'US').trim().toUpperCase();
  const code = COUNTRY_TO_LOCATION_CODE[key];
  if (!code) throw new GeoProviderError(`unsupported_country_${key}`);
  return code;
}

function resolveCountryIsoCode(country?: string): string {
  const key = (country ?? 'US').trim().toUpperCase();
  if (!COUNTRY_TO_LOCATION_CODE[key]) {
    throw new GeoProviderError(`unsupported_country_${key}`);
  }
  return key === 'UK' ? 'GB' : key;
}

export function buildGeoProbeCacheKey(input: {
  engine: GeoProbeEngine;
  country?: string;
  language?: string;
  promptText: string;
  day: string;
}): string {
  const country = (input.country ?? 'US').trim().toUpperCase();
  const language = (input.language ?? 'en').trim().toLowerCase();
  const prompt = input.promptText.trim().toLowerCase().replace(/\s+/g, ' ');
  const digest = createHash('sha256').update(prompt).digest('hex').slice(0, 32);
  return `managed:geo.prompt_probe:${input.engine}:${country}:${language}:${input.day}:${digest}`;
}

function assertDirectMarketSupported(
  engine: GeoProbeEngine,
  country?: string,
  language?: string,
): void {
  const c = (country ?? 'US').trim().toUpperCase();
  const l = (language ?? 'en').trim().toLowerCase();
  if (engine === 'deepseek_search') {
    if (c !== 'US' || (l !== 'en' && l !== 'zh')) {
      throw new GeoProviderError(`unsupported_market_${engine}_${c}_${l}`);
    }
    return;
  }
  if (c !== 'US' || l !== 'en') {
    throw new GeoProviderError(`unsupported_market_${engine}_${c}_${l}`);
  }
}

/**
 * Pre-flight deterministic check for whether an engine can execute for the
 * given market and environment without throwing a permanent config/market error.
 * Returns a short reason code when the engine should be paused/skipped instead
 * of retrying repeatedly on scheduled sweeps.
 */
export function getGeoProbeSkipReason(
  engine: GeoProbeEngine,
  country?: string,
  language?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const c = (country ?? 'US').trim().toUpperCase();
  const l = (language ?? 'en').trim().toLowerCase();

  if (engine === 'deepseek_search') {
    if (!env.DEEPSEEK_API_KEY?.trim()) return 'deepseek_search_unconfigured';
    if (c !== 'US' || (l !== 'en' && l !== 'zh')) {
      return `unsupported_market_${engine}_${c}_${l}`;
    }
    return null;
  }

  const dfsCfg = readDataForSeoConfig(env);
  if (dfsCfg.enabled && dfsCfg.gateway === 'monid' && dfsCfg.monidApiKey) {
    if (!COUNTRY_TO_LOCATION_CODE[c]) return `unsupported_country_${c}`;
    return null;
  }

  if (engine === 'chatgpt_search') {
    if (!env.OPENAI_API_KEY?.trim()) return 'chatgpt_search_unconfigured';
    if (c !== 'US' || l !== 'en') return `unsupported_market_${engine}_${c}_${l}`;
    return null;
  }

  if (engine === 'perplexity_sonar') {
    if (!env.PERPLEXITY_API_KEY?.trim()) return 'perplexity_sonar_unconfigured';
    if (c !== 'US' || l !== 'en') return `unsupported_market_${engine}_${c}_${l}`;
    return null;
  }

  return 'unsupported_geo_engine';
}

export async function runGroundedGeoProbe(input: {
  engine: GeoProbeEngine;
  prompt: string;
  country?: string;
  language?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): Promise<RawProviderObservation> {
  const env = input.env ?? process.env;
  const fetchImpl = input.fetchImpl ?? fetch;

  if (input.engine === 'deepseek_search') {
    assertDirectMarketSupported('deepseek_search', input.country, input.language);
    const lang = (input.language ?? 'en').trim().toLowerCase();
    const scopedPrompt = lang === 'zh' ? `${input.prompt} lang:zh` : `${input.prompt} lang:en`;
    return runDeepSeekSearchProbe(scopedPrompt, {
      apiKey: env.DEEPSEEK_API_KEY?.trim(),
      fetchImpl,
    });
  }

  const dfsCfg = readDataForSeoConfig(env);
  if (dfsCfg.enabled && dfsCfg.gateway === 'monid' && dfsCfg.monidApiKey) {
    const endpoint =
      input.engine === 'chatgpt_search' ? '/ai/chatgpt-search' : '/ai/perplexity-response';
    const monidInput =
      input.engine === 'chatgpt_search'
        ? {
            keyword: input.prompt,
            location_code: resolveLocationCode(input.country),
            language_code: (input.language ?? 'en').trim().toLowerCase() || 'en',
            force_web_search: true,
          }
        : {
            user_prompt: input.prompt,
            model_name: 'sonar',
            web_search_country_iso_code: resolveCountryIsoCode(input.country),
            max_output_tokens: 1024,
          };
    const monidOut = await runMonidEndpoint({
      apiKey: dfsCfg.monidApiKey,
      provider: 'dataforseo',
      endpoint,
      input: monidInput,
      timeoutMs: PROVIDER_TIMEOUT_MS,
      fetchImpl,
    });
    const parsed = parseDataForSeoAiResponse(monidOut.output);
    return {
      responseText: parsed.text,
      citations: parsed.citations,
      fanoutQueries: parsed.fanoutQueries,
      rawCostMicros: Math.round(monidOut.costUsd * 1_000_000),
    };
  }

  if (input.engine === 'chatgpt_search') {
    const key = env.OPENAI_API_KEY?.trim();
    if (!key) throw new GeoProviderError('chatgpt_search_unconfigured');
    assertDirectMarketSupported('chatgpt_search', input.country, input.language);
    return runDirectOpenAiSearchProbe(input.prompt, key, fetchImpl);
  }

  if (input.engine === 'perplexity_sonar') {
    const key = env.PERPLEXITY_API_KEY?.trim();
    if (!key) throw new GeoProviderError('perplexity_sonar_unconfigured');
    assertDirectMarketSupported('perplexity_sonar', input.country, input.language);
    return runDirectPerplexityProbe(input.prompt, key, fetchImpl);
  }

  throw new GeoProviderError('unsupported_geo_engine');
}
