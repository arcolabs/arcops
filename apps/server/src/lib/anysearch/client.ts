const ANYSEARCH_ENDPOINT = 'https://api.anysearch.com/mcp';
const ANYSEARCH_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const ANYSEARCH_MAX_CONTENT_CHARS = 30_000;

export type AnySearchConfig = {
  enabled: boolean;
  apiKey: string | null;
};

export class AnySearchError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = 'AnySearchError';
  }
}

function disabled(value: string | undefined): boolean {
  return value === '0' || value === 'false';
}

function secret(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function readAnySearchConfig(env: NodeJS.ProcessEnv = process.env): AnySearchConfig {
  return {
    enabled: !disabled(env.ANYSEARCH_ENABLED),
    apiKey: secret(env.ANYSEARCH_API_KEY),
  };
}

type JsonRpcResponse = {
  result?: {
    content?: Array<{ type?: unknown; text?: unknown }>;
  };
  error?: { code?: unknown; message?: unknown };
};

export type MarketResearchResult = {
  provider: 'anysearch';
  endpoint: 'batch_search';
  generatedAt: string;
  queries: string[];
  content: string;
};

async function requestAnySearch(input: {
  queries: string[];
  maxResults: number;
  config: AnySearchConfig;
  fetchImpl: typeof fetch;
}): Promise<MarketResearchResult> {
  if (!input.config.enabled) throw new AnySearchError('anysearch_disabled');
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-anysearch-client': 'arcops-onboarding/1.0',
  };
  if (input.config.apiKey) headers.authorization = `Bearer ${input.config.apiKey}`;

  let response: Response;
  try {
    response = await input.fetchImpl(ANYSEARCH_ENDPOINT, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'batch_search',
          arguments: {
            queries: input.queries.map((query) => ({
              query,
              max_results: input.maxResults,
            })),
          },
        },
      }),
      signal: AbortSignal.timeout(25_000),
    });
  } catch {
    throw new AnySearchError('anysearch_unreachable');
  }
  const body = await response.text();
  if (Buffer.byteLength(body) > ANYSEARCH_MAX_RESPONSE_BYTES) {
    throw new AnySearchError('anysearch_response_too_large');
  }
  if (!response.ok) throw new AnySearchError(`anysearch_http_${response.status}`);
  let parsed: JsonRpcResponse;
  try {
    parsed = JSON.parse(body) as JsonRpcResponse;
  } catch {
    throw new AnySearchError('anysearch_response_invalid');
  }
  if (parsed.error) throw new AnySearchError('anysearch_request_rejected');
  const content = (parsed.result?.content ?? [])
    .flatMap((item) => (item.type === 'text' && typeof item.text === 'string' ? [item.text] : []))
    .join('\n\n')
    .trim()
    .slice(0, ANYSEARCH_MAX_CONTENT_CHARS);
  if (!content) throw new AnySearchError('anysearch_results_missing');
  return {
    provider: 'anysearch',
    endpoint: 'batch_search',
    generatedAt: new Date().toISOString(),
    queries: input.queries,
    content,
  };
}

export async function researchMarketContext(input: {
  queries: string[];
  maxResults: number;
  config?: AnySearchConfig;
  fetchImpl?: typeof fetch;
}): Promise<MarketResearchResult> {
  const config = input.config ?? readAnySearchConfig();
  const fetchImpl = input.fetchImpl ?? fetch;
  try {
    return await requestAnySearch({ ...input, config, fetchImpl });
  } catch (error) {
    if (
      !(error instanceof AnySearchError) ||
      ![
        'anysearch_unreachable',
        'anysearch_http_429',
        'anysearch_http_500',
        'anysearch_http_502',
        'anysearch_http_503',
        'anysearch_http_504',
      ].includes(error.code)
    ) {
      throw error;
    }
    return requestAnySearch({ ...input, config, fetchImpl });
  }
}
