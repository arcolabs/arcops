// Monid is a pay-per-call gateway in front of third-party data providers
// (docs/context/arcops/integration-strategy.md, "采购通道：Monid gateway").
// It is a procurement channel, never a fact source: callers keep attributing
// evidence to the underlying provider/endpoint and only add the Monid run id
// and the cost Monid actually charged.
//
// The product path never uses Monid's runtime discover: every endpoint the
// server may call is pinned in MONID_ENDPOINTS, so a typo or a widened call
// fails closed before any request (and any spend) happens.

const MONID_API_BASE = 'https://api.monid.ai/v1';
const MONID_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MONID_POLL_INTERVAL_MS = 1_500;

export const MONID_ENDPOINTS = {
  'context.dev': ['/web/extract', '/web/scrape/sitemap'],
  ahrefs: ['/site-explorer/domain-rating', '/keywords-explorer/overview'],
  dataforseo: [
    '/onpage/content-parsing',
    '/onpage/instant-pages',
    '/domain/domain-technologies',
    '/labs/keyword-ideas',
    '/labs/keyword-overview',
    '/labs/ranked-keywords',
    '/serp/google-organic',
    '/keywords/google-trends-explore',
    '/ai/chatgpt-search',
    '/ai/perplexity-response',
    '/backlinks/summary',
    '/backlinks/bulk-new-lost-referring-domains',
    '/backlinks/referring-domains',
    '/backlinks/backlinks',
    '/backlinks/domain-pages',
  ],
  typesafe: ['/systemone'],
  anyapi: ['/brave.search'],
  litescrape: ['/brave/search'],
} as const;

export type MonidProvider = keyof typeof MONID_ENDPOINTS;
export type MonidEndpoint<P extends MonidProvider> = (typeof MONID_ENDPOINTS)[P][number];

export type ProviderGateway = 'direct' | 'monid';

export type MonidGatewayReceipt = {
  name: 'monid';
  runIds: string[];
};

export class MonidError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = 'MonidError';
  }
}

function secret(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function readMonidApiKey(env: NodeJS.ProcessEnv = process.env): string | null {
  return secret(env.MONID_API_KEY);
}

// Per-provider routing switch. Anything other than an explicit 'monid' stays
// on the direct path, so an unset or mistyped value never moves spend.
export function readProviderGateway(value: string | undefined): ProviderGateway {
  return value?.trim().toLowerCase() === 'monid' ? 'monid' : 'direct';
}

type MonidRunRecord = {
  runId?: unknown;
  status?: unknown;
  output?: unknown;
  providerResponse?: unknown;
  cost?: unknown;
  billing?: unknown;
  price?: unknown;
  billedUnits?: unknown;
};

const TERMINAL_STATUSES = new Set(['COMPLETED', 'FAILED', 'BLOCKED', 'STOPPED', 'TIMED_OUT']);

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonNegative(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

// Prefer what Monid says it charged; fall back to the settled billing figure,
// then to list price × billed units. A provider error is not billed, and the
// run record reports that as a zero cost, which this keeps.
export function monidRunCostUsd(run: MonidRunRecord): number {
  const cost = nonNegative(record(run.cost)?.value);
  if (cost !== null) return cost;
  const reported = record(record(run.billing)?.reportedCost);
  const micro = nonNegative(reported?.value);
  if (micro !== null && reported?.unit === 'MICRO_DOLLAR') return micro / 1_000_000;
  const price = record(run.price);
  const unit = nonNegative(record(price?.amount)?.value) ?? 0;
  const flat = nonNegative(record(price?.flatFee)?.value) ?? 0;
  const units = nonNegative(run.billedUnits) ?? 0;
  return flat + unit * units;
}

async function readJson(response: Response): Promise<MonidRunRecord> {
  const body = await response.text();
  if (Buffer.byteLength(body) > MONID_MAX_RESPONSE_BYTES) {
    throw new MonidError('monid_response_too_large');
  }
  try {
    const parsed = JSON.parse(body) as unknown;
    const run = record(parsed);
    if (!run) throw new Error('not an object');
    return run;
  } catch {
    throw new MonidError('monid_response_invalid');
  }
}

function httpFailure(status: number): MonidError {
  if (status === 401 || status === 403) return new MonidError('monid_unauthorized');
  if (status === 402) return new MonidError('monid_insufficient_balance');
  if (status === 408) return new MonidError('monid_run_timed_out');
  if (status === 429) return new MonidError('monid_rate_limited');
  return new MonidError(`monid_http_${status}`);
}

export type MonidRunResult = {
  runId: string;
  output: unknown;
  costUsd: number;
};

export async function runMonidEndpoint<P extends MonidProvider>(input: {
  apiKey: string | null;
  provider: P;
  endpoint: MonidEndpoint<P>;
  input: Record<string, unknown>;
  query?: Record<string, unknown>;
  // Wall-clock budget for the whole run, polling included. Callers size it to
  // the lease or request they run inside; Monid's own run timeout is longer.
  timeoutMs: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}): Promise<MonidRunResult> {
  if (!input.apiKey) throw new MonidError('monid_unconfigured');
  const allowed = MONID_ENDPOINTS[input.provider] as readonly string[] | undefined;
  if (!allowed?.includes(input.endpoint)) throw new MonidError('monid_endpoint_not_allowed');

  const fetchImpl = input.fetchImpl ?? fetch;
  const sleep = input.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = Date.now() + input.timeoutMs;
  const headers = {
    authorization: `Bearer ${input.apiKey}`,
    'content-type': 'application/json',
  };
  const remaining = () => Math.max(1, deadline - Date.now());

  let response: Response;
  const hasQuery = Boolean(input.query && Object.keys(input.query).length > 0);
  const hasBody = Object.keys(input.input).length > 0;
  const payloadInput = hasQuery
    ? hasBody
      ? { body: input.input, queryParams: input.query }
      : { queryParams: input.query }
    : input.input;
  try {
    response = await fetchImpl(`${MONID_API_BASE}/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        provider: input.provider,
        endpoint: input.endpoint,
        input: payloadInput,
      }),
      signal: AbortSignal.timeout(remaining()),
    });
  } catch {
    throw new MonidError('monid_unreachable');
  }
  // A synchronous run mirrors the provider's HTTP status, so a non-2xx body
  // can still be a COMPLETED run that carries the provider error. Parse first
  // and only fall back to the HTTP status when there is no run record.
  let run: MonidRunRecord;
  try {
    run = await readJson(response);
  } catch (error) {
    if (!response.ok) throw httpFailure(response.status);
    throw error;
  }
  if (typeof run.status !== 'string' && !response.ok) throw httpFailure(response.status);

  while (typeof run.status === 'string' && !TERMINAL_STATUSES.has(run.status)) {
    const runId = typeof run.runId === 'string' ? run.runId : null;
    if (!runId) throw new MonidError('monid_response_invalid');
    if (Date.now() + MONID_POLL_INTERVAL_MS >= deadline) {
      throw new MonidError('monid_run_timed_out');
    }
    await sleep(MONID_POLL_INTERVAL_MS);
    let poll: Response;
    try {
      poll = await fetchImpl(`${MONID_API_BASE}/runs/${encodeURIComponent(runId)}`, {
        method: 'GET',
        headers: { authorization: headers.authorization },
        signal: AbortSignal.timeout(remaining()),
      });
    } catch {
      throw new MonidError('monid_unreachable');
    }
    if (!poll.ok) throw httpFailure(poll.status);
    run = await readJson(poll);
  }

  if (typeof run.runId !== 'string' || !run.runId) throw new MonidError('monid_response_invalid');
  switch (run.status) {
    case 'COMPLETED':
      break;
    case 'BLOCKED':
      // A Monid workspace control (budget or run cap) refused the run before
      // it reached the provider. Nothing was spent.
      throw new MonidError('monid_run_blocked');
    case 'TIMED_OUT':
      throw new MonidError('monid_run_timed_out');
    case 'STOPPED':
      throw new MonidError('monid_run_stopped');
    default:
      throw new MonidError('monid_run_failed');
  }
  const providerStatus = nonNegative(record(run.providerResponse)?.httpStatus);
  if (providerStatus !== null && providerStatus >= 400) {
    throw new MonidError(`monid_provider_http_${providerStatus}`);
  }
  if (run.output === null || run.output === undefined) {
    throw new MonidError('monid_output_missing');
  }
  const output = await resolveOffloadedOutput(run.output, fetchImpl, remaining());
  return { runId: run.runId, output, costUsd: monidRunCostUsd(run) };
}

// Monid offloads a large output to a signed download link instead of
// inlining it (observed 2026-11-13: a 267 KB dataforseo /backlinks/domain-pages
// result came back as { data: { download_link, content_type } }). The link
// is fetched under the same size cap, and only from Monid's own file host.
const MONID_OFFLOAD_HOST = 'sfs.monid.ai';

export function offloadedOutputLink(output: unknown): string | null {
  const data = record(record(output)?.data);
  const link = data?.download_link;
  if (typeof link !== 'string') return null;
  if (data?.content_type !== undefined && data.content_type !== 'application/json') return null;
  try {
    const url = new URL(link);
    return url.protocol === 'https:' && url.hostname === MONID_OFFLOAD_HOST ? url.toString() : null;
  } catch {
    return null;
  }
}

async function resolveOffloadedOutput(
  output: unknown,
  fetchImpl: typeof fetch,
  remainingMs: number,
): Promise<unknown> {
  if (!record(output) || !record(record(output)?.data)?.download_link) return output;
  const link = offloadedOutputLink(output);
  if (!link) throw new MonidError('monid_output_offload_invalid');
  // The download shares the run's wall-clock budget, so it cannot outlive
  // the caller's timeout or the Employee lease that wraps it.
  const response = await fetchImpl(link, { signal: AbortSignal.timeout(remainingMs) });
  if (!response.ok) throw new MonidError(`monid_output_offload_http_${response.status}`);
  const body = await response.text();
  if (Buffer.byteLength(body) > MONID_MAX_RESPONSE_BYTES) {
    throw new MonidError('monid_response_too_large');
  }
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new MonidError('monid_output_offload_invalid');
  }
}
