import http from 'node:http';
import https from 'node:https';
import {
  isNonPublicIpLiteral,
  resolveValidatedDeliveryUrl,
  type LookupFn,
  type ValidatedDeliveryTarget,
} from '@/lib/events/url-guard';
import { createPinnedLookup } from '@/lib/indexnow';
import {
  MonidError,
  readMonidApiKey,
  readProviderGateway,
  runMonidEndpoint,
  type MonidEndpoint,
  type MonidGatewayReceipt,
  type ProviderGateway,
} from '@/lib/monid/client';
import { utcDayKey } from '@/lib/utc-day';

const DATAFORSEO_API_BASE = 'https://api.dataforseo.com/v3';
// Same budget as the direct call: the Employee lease that wraps a provider
// request is sized to it (DATAFORSEO_PROVIDER_TIMEOUT_MS in employee-runtime).
const DATAFORSEO_REQUEST_TIMEOUT_MS = 25_000;

// The v3 endpoints Arcops calls, mapped to the Monid endpoint that wraps each
// one. Monid returns the v3 task's `result` array unchanged (verified
// 2026-10-04 for the first four, 2026-10-08 for keyword_overview), so the
// parsers below are shared.
const MONID_DATAFORSEO_ENDPOINTS: Record<string, MonidEndpoint<'dataforseo'>> = {
  'on_page/content_parsing/live': '/onpage/content-parsing',
  'domain_analytics/technologies/domain_technologies/live': '/domain/domain-technologies',
  'dataforseo_labs/google/keyword_ideas/live': '/labs/keyword-ideas',
  'dataforseo_labs/google/keyword_overview/live': '/labs/keyword-overview',
  'dataforseo_labs/google/ranked_keywords/live': '/labs/ranked-keywords',
  'serp/google/organic/live/advanced': '/serp/google-organic',
  'backlinks/summary/live': '/backlinks/summary',
  'backlinks/bulk_new_lost_referring_domains/live': '/backlinks/bulk-new-lost-referring-domains',
  'backlinks/referring_domains/live': '/backlinks/referring-domains',
  'backlinks/backlinks/live': '/backlinks/backlinks',
  'backlinks/domain_pages/live': '/backlinks/domain-pages',
};
const DATAFORSEO_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export type DataForSeoConfig = {
  enabled: boolean;
  login: string | null;
  password: string | null;
  runCostLimitUsd: number;
  dayCostLimitUsd: number;
  // DATAFORSEO_GATEWAY=monid routes the same requests through Monid with
  // MONID_API_KEY; anything else keeps the direct call. Optional so a config
  // built without it means the direct path.
  gateway?: ProviderGateway;
  monidApiKey?: string | null;
};

export class DataForSeoError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = 'DataForSeoError';
  }
}

function enabled(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

function secret(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function readDataForSeoConfig(env: NodeJS.ProcessEnv = process.env): DataForSeoConfig {
  const configuredLimit = Number(env.DATAFORSEO_RUN_COST_LIMIT_USD ?? 2);
  const configuredDayLimit = Number(env.DATAFORSEO_DAY_COST_LIMIT_USD ?? 5);
  return {
    enabled: enabled(env.DATAFORSEO_ENABLED),
    login: secret(env.DATAFORSEO_LOGIN),
    password: secret(env.DATAFORSEO_PASSWORD),
    runCostLimitUsd:
      Number.isFinite(configuredLimit) && configuredLimit > 0 ? Math.min(configuredLimit, 2) : 2,
    // Per (org, site, day) ceiling across runs. The per-run cap resets on
    // every retry (each retry is a new run with fresh headroom), so without a
    // day ceiling a retry loop spends attempts × run-cap unbounded.
    dayCostLimitUsd:
      Number.isFinite(configuredDayLimit) && configuredDayLimit > 0
        ? Math.min(configuredDayLimit, 10)
        : 5,
    gateway: readProviderGateway(env.DATAFORSEO_GATEWAY),
    monidApiKey: readMonidApiKey(env),
  };
}

export function dataForSeoConfigured(config: DataForSeoConfig): boolean {
  if (!config.enabled) return false;
  return config.gateway === 'monid'
    ? Boolean(config.monidApiKey)
    : Boolean(config.login && config.password);
}

function configured(config: DataForSeoConfig): void {
  if (!config.enabled) throw new DataForSeoError('dataforseo_disabled');
  if (!dataForSeoConfigured(config)) throw new DataForSeoError('dataforseo_unconfigured');
}

type ProviderTask = {
  status_code?: unknown;
  status_message?: unknown;
  cost?: unknown;
  result?: unknown;
};

type ProviderEnvelope = {
  status_code?: unknown;
  tasks?: unknown;
};

type DataForSeoResult = {
  endpoint: string;
  costUsd: number;
  tasks: ProviderTask[];
  monidRunId?: string;
};

function gatewayReceipt(runIds: Array<string | undefined>): { gateway?: MonidGatewayReceipt } {
  const ids = runIds.filter((id): id is string => Boolean(id));
  return ids.length > 0 ? { gateway: { name: 'monid', runIds: ids } } : {};
}

function finiteNonNegative(value: unknown): number {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function objects(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter(
        (candidate): candidate is Record<string, unknown> =>
          Boolean(candidate) && typeof candidate === 'object' && !Array.isArray(candidate),
      )
    : [];
}

function taskItems(tasks: ProviderTask[]): Record<string, unknown>[] {
  return tasks.flatMap((task) =>
    objects(task.result).flatMap((result) => {
      const items = objects(result.items);
      return items.length > 0 ? items : [result];
    }),
  );
}

async function requestDataForSeo(input: {
  endpoint: string;
  payload: Array<Record<string, unknown>>;
  config?: DataForSeoConfig;
  fetchImpl?: typeof fetch;
}): Promise<DataForSeoResult> {
  const config = input.config ?? readDataForSeoConfig();
  configured(config);
  if (config.gateway === 'monid') return requestDataForSeoViaMonid(input, config);
  let response: Response;
  try {
    response = await (input.fetchImpl ?? fetch)(`${DATAFORSEO_API_BASE}/${input.endpoint}`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${config.login ?? ''}:${config.password ?? ''}`).toString('base64')}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(input.payload),
      signal: AbortSignal.timeout(DATAFORSEO_REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new DataForSeoError('dataforseo_unreachable');
  }
  const body = await response.text();
  if (Buffer.byteLength(body) > DATAFORSEO_MAX_RESPONSE_BYTES) {
    throw new DataForSeoError('dataforseo_response_too_large');
  }
  let parsed: ProviderEnvelope;
  try {
    parsed = JSON.parse(body) as ProviderEnvelope;
  } catch {
    throw new DataForSeoError('dataforseo_response_invalid');
  }
  if (!response.ok) throw new DataForSeoError(`dataforseo_http_${response.status}`);
  if (Number(parsed.status_code) !== 20_000) {
    throw new DataForSeoError('dataforseo_request_rejected');
  }
  const tasks = objects(parsed.tasks) as ProviderTask[];
  if (tasks.length === 0 || tasks.some((task) => Number(task.status_code) !== 20_000)) {
    throw new DataForSeoError('dataforseo_task_failed');
  }
  return {
    endpoint: input.endpoint,
    costUsd: tasks.reduce((total, task) => total + finiteNonNegative(task.cost), 0),
    tasks,
  };
}

async function requestDataForSeoViaMonid(
  input: {
    endpoint: string;
    payload: Array<Record<string, unknown>>;
    fetchImpl?: typeof fetch;
  },
  config: DataForSeoConfig,
): Promise<DataForSeoResult> {
  const endpoint = MONID_DATAFORSEO_ENDPOINTS[input.endpoint];
  // Every caller sends exactly one task; Monid takes one input per run.
  const task = input.payload[0];
  if (!endpoint || !task || input.payload.length !== 1) {
    throw new DataForSeoError('dataforseo_gateway_endpoint_unsupported');
  }
  let run;
  try {
    run = await runMonidEndpoint({
      apiKey: config.monidApiKey ?? null,
      provider: 'dataforseo',
      endpoint,
      input: task,
      timeoutMs: DATAFORSEO_REQUEST_TIMEOUT_MS,
      fetchImpl: input.fetchImpl,
    });
  } catch (error) {
    if (error instanceof MonidError) throw new DataForSeoError(`dataforseo_${error.code}`);
    throw error;
  }
  if (!Array.isArray(run.output)) throw new DataForSeoError('dataforseo_response_invalid');
  if (Buffer.byteLength(JSON.stringify(run.output)) > DATAFORSEO_MAX_RESPONSE_BYTES) {
    throw new DataForSeoError('dataforseo_response_too_large');
  }
  return {
    endpoint: input.endpoint,
    // Monid reports the charged amount (its markup included), which is what
    // the spend ledger must settle against.
    costUsd: run.costUsd,
    tasks: [{ status_code: 20_000, cost: run.costUsd, result: run.output }],
    monidRunId: run.runId,
  };
}

function compact(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().replace(/\s+/g, ' ');
  return normalized ? normalized.slice(0, max) : null;
}

function collectContent(value: unknown, output: string[], depth = 0): void {
  if (depth > 8 || output.join('\n').length >= 30_000) return;
  if (Array.isArray(value)) {
    for (const entry of value.slice(0, 500)) collectContent(entry, output, depth + 1);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  const text = compact(record.text, 4_000);
  if (text) output.push(text);
  for (const [key, child] of Object.entries(record)) {
    if (key === 'text' || key === 'custom_js_response' || key === 'raw_html') continue;
    collectContent(child, output, depth + 1);
  }
}

function findSectionLanguage(pageContent: unknown): string | null {
  // DataForSEO declares page language inside a top-level page_content
  // section (e.g. main_topic.language). Only direct sections are
  // consulted — a recursive walk could pick a stray nested 'language'
  // key (a comment, a review) over the page's actual declaration.
  if (!pageContent || typeof pageContent !== 'object' || Array.isArray(pageContent)) return null;
  for (const section of Object.values(pageContent as Record<string, unknown>)) {
    if (section && typeof section === 'object' && !Array.isArray(section)) {
      const found = compact((section as Record<string, unknown>).language, 32);
      if (found) return found;
    }
  }
  return null;
}

export type PublicSiteEvidence = {
  provider: 'dataforseo';
  endpoint: 'on_page/content_parsing/live';
  costUsd: number;
  gateway?: MonidGatewayReceipt;
  url: string;
  title: string | null;
  description: string | null;
  detectedLocale: string | null;
  content: string;
  links: Array<{ text: string | null; url: string }>;
};

export async function inspectPublicSite(input: {
  url: string;
  config?: DataForSeoConfig;
  fetchImpl?: typeof fetch;
}): Promise<PublicSiteEvidence> {
  const response = await requestDataForSeo({
    endpoint: 'on_page/content_parsing/live',
    payload: [{ url: input.url }],
    config: input.config,
    fetchImpl: input.fetchImpl,
  });
  const item = taskItems(response.tasks)[0];
  if (!item) throw new DataForSeoError('dataforseo_site_content_missing');
  const pageContent = item.page_content;
  const textParts: string[] = [];
  collectContent(pageContent, textParts);
  const content = [...new Set(textParts)].join('\n').slice(0, 30_000);
  const meta =
    item.meta && typeof item.meta === 'object' && !Array.isArray(item.meta)
      ? (item.meta as Record<string, unknown>)
      : {};
  const linkRows: Array<{ text: string | null; url: string }> = [];
  const visitLinks = (value: unknown, depth = 0) => {
    if (depth > 8 || linkRows.length >= 100) return;
    if (Array.isArray(value)) {
      for (const entry of value) visitLinks(entry, depth + 1);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const row = value as Record<string, unknown>;
    const url = compact(row.url, 20_000);
    if (url && /^https?:\/\//.test(url)) {
      linkRows.push({ text: compact(row.anchor_text ?? row.text, 500), url });
    }
    for (const child of Object.values(row)) visitLinks(child, depth + 1);
  };
  visitLinks(pageContent);
  const title = compact(meta.title ?? meta.meta_title, 500);
  const description = compact(meta.description, 2_000);
  const detectedLocale =
    compact(
      item.language ?? meta.language ?? meta.content_language ?? meta.og_locale ?? meta.locale,
      32,
    ) ?? findSectionLanguage(pageContent);
  if (!content && !title && !description) {
    throw new DataForSeoError('dataforseo_site_content_missing');
  }
  return {
    provider: 'dataforseo',
    endpoint: 'on_page/content_parsing/live',
    costUsd: response.costUsd,
    ...gatewayReceipt([response.monidRunId]),
    url: compact(item.url, 20_000) ?? input.url,
    title,
    description,
    detectedLocale,
    content,
    links: [...new Map(linkRows.map((link) => [link.url, link])).values()].slice(0, 100),
  };
}

export type DomainLocaleEvidence = {
  provider: 'dataforseo';
  endpoint: 'domain_analytics/technologies/domain_technologies/live';
  costUsd: number;
  gateway?: MonidGatewayReceipt;
  countryCode: string | null;
  languageCode: string | null;
};

export async function inspectDomainLocale(input: {
  domain: string;
  config?: DataForSeoConfig;
  fetchImpl?: typeof fetch;
}): Promise<DomainLocaleEvidence> {
  const response = await requestDataForSeo({
    endpoint: 'domain_analytics/technologies/domain_technologies/live',
    payload: [{ target: input.domain }],
    config: input.config,
    fetchImpl: input.fetchImpl,
  });
  const item = taskItems(response.tasks)[0];
  if (!item) throw new DataForSeoError('dataforseo_domain_locale_missing');
  return {
    provider: 'dataforseo',
    endpoint: 'domain_analytics/technologies/domain_technologies/live',
    costUsd: response.costUsd,
    ...gatewayReceipt([response.monidRunId]),
    countryCode: compact(item.country_iso_code, 2)?.toUpperCase() ?? null,
    languageCode:
      compact(item.content_language_code ?? item.language_code, 8)?.toLowerCase() ?? null,
  };
}

export type KeywordDemandRow = {
  keyword: string;
  searchVolume: number;
  cpcUsd: number;
  competition: number;
  intent: string | null;
  monthlySearches: Array<{ year: number; month: number; searchVolume: number }>;
};

// What the seeds themselves measured (2026-10-08, ExampleApp run): keyword ideas
// returns related terms, not the seeds, so for a niche product every row was a
// broad consumer term while the SERP was read for the seeds, and no keyword had
// both demand and a SERP. `measured` seeds are in `rows` (first, never cut by
// the limit); `no_data` means the provider returned no volume (Google hides
// adult terms, for example), which is unknown demand, not zero demand.
export type SeedDemandStatus = 'measured' | 'no_data' | 'unavailable';

export type KeywordDemandEvidence = {
  provider: 'dataforseo';
  endpoint: 'dataforseo_labs/google/keyword_ideas/live';
  costUsd: number;
  gateway?: MonidGatewayReceipt;
  locationName: string;
  languageName: string;
  seeds: string[];
  rows: KeywordDemandRow[];
  seedCoverage?: Array<{ keyword: string; status: SeedDemandStatus }>;
};

function demandRowsFromTasks(tasks: ProviderTask[]): KeywordDemandRow[] {
  return taskItems(tasks).flatMap((item): KeywordDemandRow[] => {
    const keywordData =
      item.keyword_data && typeof item.keyword_data === 'object'
        ? (item.keyword_data as Record<string, unknown>)
        : item;
    const info =
      keywordData.keyword_info && typeof keywordData.keyword_info === 'object'
        ? (keywordData.keyword_info as Record<string, unknown>)
        : {};
    const intentInfo =
      keywordData.search_intent_info && typeof keywordData.search_intent_info === 'object'
        ? (keywordData.search_intent_info as Record<string, unknown>)
        : {};
    const keyword = compact(keywordData.keyword ?? item.keyword, 500);
    if (!keyword) return [];
    const monthlySearches = objects(info.monthly_searches)
      .flatMap((month) => {
        const year = Number(month.year);
        const monthNumber = Number(month.month);
        const searchVolume = finiteNonNegative(month.search_volume);
        return Number.isInteger(year) && Number.isInteger(monthNumber)
          ? [{ year, month: monthNumber, searchVolume }]
          : [];
      })
      .slice(0, 24);
    return [
      {
        keyword,
        searchVolume: finiteNonNegative(info.search_volume),
        cpcUsd: finiteNonNegative(info.cpc),
        competition: finiteNonNegative(info.competition),
        intent: compact(intentInfo.main_intent, 100),
        monthlySearches,
      },
    ];
  });
}

function hasVolume(item: Record<string, unknown>): boolean {
  const keywordData =
    item.keyword_data && typeof item.keyword_data === 'object'
      ? (item.keyword_data as Record<string, unknown>)
      : item;
  const info = keywordData.keyword_info as Record<string, unknown> | undefined;
  return typeof info?.search_volume === 'number';
}

export async function researchKeywordDemand(input: {
  seeds: string[];
  locationName: string;
  languageName: string;
  limit: number;
  config?: DataForSeoConfig;
  fetchImpl?: typeof fetch;
}): Promise<KeywordDemandEvidence> {
  const response = await requestDataForSeo({
    endpoint: 'dataforseo_labs/google/keyword_ideas/live',
    payload: [
      {
        keywords: input.seeds,
        location_name: input.locationName,
        language_name: input.languageName,
        limit: input.limit,
      },
    ],
    config: input.config,
    fetchImpl: input.fetchImpl,
  });
  const ideaRows = demandRowsFromTasks(response.tasks)
    .sort((a, b) => b.searchVolume - a.searchVolume)
    .slice(0, input.limit);

  // The seeds' own demand, so a keyword whose SERP is read can also carry its
  // volume. Fail-soft: without it the evidence is what it was before.
  let seedRows: KeywordDemandRow[] = [];
  let seedCoverage: KeywordDemandEvidence['seedCoverage'] = input.seeds.map((keyword) => ({
    keyword,
    status: 'unavailable' as const,
  }));
  let seedCostUsd = 0;
  let seedRunId: string | undefined;
  try {
    const overview = await requestDataForSeo({
      endpoint: 'dataforseo_labs/google/keyword_overview/live',
      payload: [
        {
          keywords: input.seeds,
          location_name: input.locationName,
          language_name: input.languageName,
        },
      ],
      config: input.config,
      fetchImpl: input.fetchImpl,
    });
    seedCostUsd = overview.costUsd;
    seedRunId = overview.monidRunId;
    const measured = new Set(
      taskItems(overview.tasks)
        .filter(hasVolume)
        .map((item) => String(item.keyword ?? '').toLowerCase()),
    );
    seedRows = demandRowsFromTasks(overview.tasks).filter((row) =>
      measured.has(row.keyword.toLowerCase()),
    );
    seedCoverage = input.seeds.map((keyword) => ({
      keyword,
      status: measured.has(keyword.toLowerCase()) ? ('measured' as const) : ('no_data' as const),
    }));
  } catch {
    // Keep `unavailable` coverage; the idea rows still stand.
  }
  const seedKeys = new Set(seedRows.map((row) => row.keyword.toLowerCase()));
  const rows = [
    ...seedRows.sort((a, b) => b.searchVolume - a.searchVolume),
    ...ideaRows.filter((row) => !seedKeys.has(row.keyword.toLowerCase())),
  ];
  return {
    provider: 'dataforseo',
    endpoint: 'dataforseo_labs/google/keyword_ideas/live',
    costUsd: response.costUsd + seedCostUsd,
    ...gatewayReceipt([response.monidRunId, seedRunId]),
    locationName: input.locationName,
    languageName: input.languageName,
    seeds: input.seeds,
    rows,
    seedCoverage,
  };
}

export type SerpEvidence = {
  provider: 'dataforseo';
  endpoint: 'serp/google/organic/live/advanced';
  costUsd: number;
  gateway?: MonidGatewayReceipt;
  locationName: string;
  languageName: string;
  results: Array<{
    keyword: string;
    items: Array<{
      rank: number;
      title: string;
      url: string;
      domain: string;
      description: string | null;
    }>;
  }>;
};

export async function inspectSerps(input: {
  keywords: string[];
  locationName: string;
  languageName: string;
  config?: DataForSeoConfig;
  fetchImpl?: typeof fetch;
}): Promise<SerpEvidence> {
  const results: SerpEvidence['results'] = [];
  const monidRunIds: Array<string | undefined> = [];
  let costUsd = 0;
  // Serial by design: this is a user-facing onboarding run, not a bulk rank
  // tracker, and predictable provider load matters more than a few seconds.
  for (const keyword of input.keywords) {
    const response = await requestDataForSeo({
      endpoint: 'serp/google/organic/live/advanced',
      payload: [
        {
          keyword,
          location_name: input.locationName,
          language_name: input.languageName,
          device: 'desktop',
          depth: 10,
        },
      ],
      config: input.config,
      fetchImpl: input.fetchImpl,
    });
    costUsd += response.costUsd;
    monidRunIds.push(response.monidRunId);
    const items = taskItems(response.tasks)
      .flatMap((item) => {
        if (item.type !== 'organic') return [];
        const title = compact(item.title, 1_000);
        const url = compact(item.url, 20_000);
        const domain = compact(item.domain, 500);
        const rank = Number(item.rank_absolute ?? item.rank_group);
        if (!title || !url || !domain || !Number.isInteger(rank)) return [];
        return [
          {
            rank,
            title,
            url,
            domain,
            description: compact(item.description, 2_000),
          },
        ];
      })
      .sort((a, b) => a.rank - b.rank)
      .slice(0, 10);
    results.push({ keyword, items });
  }
  return {
    provider: 'dataforseo',
    endpoint: 'serp/google/organic/live/advanced',
    costUsd,
    ...gatewayReceipt(monidRunIds),
    locationName: input.locationName,
    languageName: input.languageName,
    results,
  };
}

type AuthorityInput = { domain: string; config?: DataForSeoConfig; fetchImpl?: typeof fetch };
type AuthorityListInput = AuthorityInput & { limit?: number };

function authorityNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function authorityLimit(value: number | undefined): number {
  return Number.isInteger(value) && value! > 0 ? Math.min(value!, 100) : 100;
}

async function authorityRequest(
  endpoint: string,
  payload: Record<string, unknown>,
  input: AuthorityInput,
) {
  const response = await requestDataForSeo({
    endpoint,
    payload: [payload],
    config: input.config,
    fetchImpl: input.fetchImpl,
  });
  const results = response.tasks.flatMap((task) => objects(task.result));
  if (!results.length) throw new DataForSeoError('dataforseo_authority_result_missing');
  return {
    provider: 'dataforseo' as const,
    endpoint,
    costUsd: response.costUsd,
    ...gatewayReceipt([response.monidRunId]),
    results,
  };
}

export async function inspectAuthoritySummary(input: AuthorityInput) {
  const { results, ...receipt } = await authorityRequest(
    'backlinks/summary/live',
    { target: input.domain, include_subdomains: true },
    input,
  );
  const row = results[0];
  return {
    ...receipt,
    referringDomains: authorityNumber(row.referring_domains),
    referringMainDomains: authorityNumber(row.referring_main_domains),
    backlinks: authorityNumber(row.backlinks),
    // A domain can send both dofollow and nofollow links. Subtracting the
    // nofollow-domain count from all domains would undercount dofollow.
    dofollowReferringDomains: authorityNumber(row.referring_domains_dofollow),
    rank: authorityNumber(row.rank),
    spamScore: authorityNumber(row.backlinks_spam_score ?? row.spam_score),
    brokenBacklinks: authorityNumber(row.broken_backlinks),
  };
}

export async function inspectAuthorityDomainRating(
  input: AuthorityInput & { date?: string },
): Promise<{
  provider: 'ahrefs';
  endpoint: '/site-explorer/domain-rating';
  costUsd: number;
  gateway?: MonidGatewayReceipt;
  domainRating: number | null;
  ahrefsRank: number | null;
}> {
  const config = input.config ?? readDataForSeoConfig();
  configured(config);
  if (config.gateway !== 'monid' || !config.monidApiKey) {
    return {
      provider: 'ahrefs',
      endpoint: '/site-explorer/domain-rating',
      costUsd: 0,
      domainRating: null,
      ahrefsRank: null,
    };
  }
  const date = input.date ?? utcDayKey(new Date());
  let run;
  try {
    run = await runMonidEndpoint({
      apiKey: config.monidApiKey,
      provider: 'ahrefs',
      endpoint: '/site-explorer/domain-rating',
      input: { queryParams: { target: input.domain, date } },
      timeoutMs: DATAFORSEO_REQUEST_TIMEOUT_MS,
      fetchImpl: input.fetchImpl,
    });
  } catch (error) {
    if (error instanceof MonidError) throw new DataForSeoError(`ahrefs_${error.code}`);
    throw error;
  }
  const out =
    run.output && typeof run.output === 'object' && !Array.isArray(run.output)
      ? (run.output as Record<string, unknown>)
      : null;
  const data =
    out?.data && typeof out.data === 'object' && !Array.isArray(out.data)
      ? (out.data as Record<string, unknown>)
      : out;
  const rawDr = authorityNumber(data?.domain_rating);
  const domainRating = rawDr !== null && rawDr <= 100 ? Math.round(rawDr * 10) / 10 : null;
  const ahrefsRank = authorityNumber(data?.ahrefs_rank);
  return {
    provider: 'ahrefs',
    endpoint: '/site-explorer/domain-rating',
    costUsd: run.costUsd,
    ...gatewayReceipt([run.runId]),
    domainRating,
    ahrefsRank:
      ahrefsRank !== null && Number.isInteger(ahrefsRank) && ahrefsRank > 0 ? ahrefsRank : null,
  };
}

export async function inspectAuthorityChanges(input: AuthorityInput & { dateFrom?: string }) {
  const dateFrom = input.dateFrom ?? utcDayKey(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000));
  const { results, ...receipt } = await authorityRequest(
    'backlinks/bulk_new_lost_referring_domains/live',
    { targets: [input.domain], date_from: dateFrom },
    input,
  );
  const rows = results.flatMap((result) =>
    objects(result.items).length ? objects(result.items) : [result],
  );
  const row = rows.find((item) => item.target === input.domain) ?? rows[0];
  return {
    ...receipt,
    newReferringDomains: authorityNumber(row?.new_referring_domains),
    lostReferringDomains: authorityNumber(row?.lost_referring_domains),
    rows: rows.map((item) => ({
      target: compact(item.target, 500),
      newReferringDomains: authorityNumber(item.new_referring_domains),
      lostReferringDomains: authorityNumber(item.lost_referring_domains),
    })),
  };
}

export async function inspectAuthorityTopTargets(input: AuthorityListInput) {
  const limit = authorityLimit(input.limit);
  const { results, ...receipt } = await authorityRequest(
    'backlinks/domain_pages/live',
    {
      target: input.domain,
      limit,
      offset: 0,
      // Only pages that actually have backlinks; unfiltered, domain_pages
      // lists every crawled page of the domain.
      filters: ['page_summary.backlinks', '>', 0],
      order_by: ['page_summary.referring_domains,desc'],
    },
    input,
  );
  return { ...receipt, rows: authorityPages(results).slice(0, limit) };
}

function authorityPages(results: Record<string, unknown>[]) {
  return results
    .flatMap((result) => objects(result.items))
    .flatMap((item) => {
      const url = compact(item.page ?? item.url ?? item.target, 20_000);
      const summary =
        item.page_summary &&
        typeof item.page_summary === 'object' &&
        !Array.isArray(item.page_summary)
          ? (item.page_summary as Record<string, unknown>)
          : item;
      return url && authorityNumber(summary.backlinks) !== null && Number(summary.backlinks) > 0
        ? [
            {
              url,
              referringDomains: authorityNumber(summary.referring_domains),
              backlinks: authorityNumber(summary.backlinks),
            },
          ]
        : [];
    });
}

export async function inspectAuthorityLinkedPages(input: AuthorityListInput & { offset?: number }) {
  const limit = authorityLimit(input.limit);
  const offset = Number.isInteger(input.offset) && input.offset! >= 0 ? input.offset! : 0;
  const { results, ...receipt } = await authorityRequest(
    'backlinks/domain_pages/live',
    {
      target: input.domain,
      limit,
      offset,
      // Unfiltered, domain_pages lists every crawled page (e.g. 4,232 for a
      // large domain against 14 pages with backlinks), so the backlinked set
      // could never complete.
      filters: ['page_summary.backlinks', '>', 0],
      order_by: ['page_summary.backlinks,desc'],
    },
    input,
  );
  const rows = authorityPages(results);
  const totalCount = authorityNumber(results[0]?.total_count);
  const rawItems = results.flatMap((result) => objects(result.items));
  return {
    ...receipt,
    rows,
    totalCount,
    offset,
    limit,
    // Filtering rows cannot advance the provider offset or prove that all
    // linked URLs were seen. Completeness is based on raw pagination only.
    complete:
      totalCount !== null ? offset + rawItems.length >= totalCount : rawItems.length < limit,
  };
}

export async function inspectAuthorityBroken(input: AuthorityListInput) {
  const limit = authorityLimit(input.limit);
  const { results, ...receipt } = await authorityRequest(
    'backlinks/backlinks/live',
    { target: input.domain, limit, filters: ['is_broken', '=', true] },
    input,
  );
  const rawItems = results.flatMap((result) => objects(result.items));
  const totalCount = authorityNumber(results[0]?.total_count);
  return {
    ...receipt,
    totalCount,
    // True only when every broken backlink fit in this one response.
    complete: totalCount !== null ? rawItems.length >= totalCount : rawItems.length < limit,
    rows: results
      .flatMap((result) => objects(result.items))
      .flatMap((item) => {
        const url = compact(item.url_to, 20_000);
        const sourceUrl = compact(item.url_from, 20_000);
        return url && sourceUrl
          ? [
              {
                url,
                sourceUrl,
                sourceDomain: compact(item.domain_from, 500),
                statusCode: authorityNumber(item.url_to_status_code ?? item.http_status_code),
                rank: authorityNumber(item.rank),
              },
            ]
          : [];
      }),
  };
}

export type BrokenTargetRow = {
  url: string;
  sourceUrl: string;
  sourceDomain?: string | null;
  statusCode: number | null;
  rank?: number | null;
};

export type BrokenTargetRedirectHop = {
  url: string;
  statusCode: number;
  location: string | null;
};

export type BrokenTargetDiagnosticHeaders = {
  cfRay: string | null;
  xWaf: string | null;
  retryAfter: string | null;
  server: string | null;
};

export type BrokenTargetProbeDiagnostic = {
  checkedAt: string;
  method: 'HEAD' | 'GET';
  statusCode: number | null;
  finalUrl: string | null;
  redirectChain: BrokenTargetRedirectHop[];
  headers: BrokenTargetDiagnosticHeaders;
  error?: string | null;
};

const BROKEN_TARGET_SKIP_SUFFIXES = ['.test', '.example', '.invalid', '.localhost'] as const;
const MAX_BROKEN_TARGET_PROBES = 25;
const MAX_BROKEN_TARGET_REDIRECTS = 5;
const BROKEN_TARGET_PROBE_TIMEOUT_MS = 5_000;
const BROKEN_TARGET_PROBE_CONCURRENCY = 5;
const BROKEN_TARGET_SAME_HOST_DELAY_MS = 250;
const BROKEN_TARGET_PROBE_HEADERS = {
  'user-agent': 'ArcopsLinkCheck/1.0 (+https://arcops.cc)',
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
} as const;

function emptyDiagnosticHeaders(): BrokenTargetDiagnosticHeaders {
  return {
    cfRay: null,
    xWaf: null,
    retryAfter: null,
    server: null,
  };
}

function readDiagnosticHeader(headers: Headers | null | undefined, name: string): string | null {
  const raw = headers?.get?.(name)?.trim();
  if (!raw) return null;
  return raw.slice(0, 200);
}

function extractDiagnosticHeaders(
  headers: Headers | null | undefined,
): BrokenTargetDiagnosticHeaders {
  if (!headers) return emptyDiagnosticHeaders();
  return {
    cfRay: readDiagnosticHeader(headers, 'cf-ray'),
    xWaf: readDiagnosticHeader(headers, 'x-waf') ?? readDiagnosticHeader(headers, 'cf-mitigated'),
    retryAfter: readDiagnosticHeader(headers, 'retry-after'),
    server: readDiagnosticHeader(headers, 'server'),
  };
}

function normalizeProbeDomain(domain: string): string {
  return domain
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/\.+$/, '');
}

function isSkippableProbeDomain(domain: string): boolean {
  if (!domain || domain === 'localhost' || isNonPublicIpLiteral(domain)) return true;
  return BROKEN_TARGET_SKIP_SUFFIXES.some((suffix) => domain.endsWith(suffix));
}

function isAllowedBrokenTargetUrl(rawUrl: string, domain: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .replace(/\.+$/, '');
    if (!host || host === 'localhost' || isNonPublicIpLiteral(host)) return false;
    return host === domain || host.endsWith(`.${domain}`);
  } catch {
    return false;
  }
}

async function assertProbeHopAllowed(
  rawUrl: string,
  lookup?: LookupFn,
): Promise<ValidatedDeliveryTarget> {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('unsupported_protocol');
  }
  const bareHost = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!bareHost || bareHost === 'localhost' || isNonPublicIpLiteral(bareHost)) {
    throw new Error('url_points_to_internal_network');
  }
  return resolveValidatedDeliveryUrl(parsed.toString(), {
    allowHttp: true,
    lookup,
  });
}

async function pinnedProbeRequest(
  validated: ValidatedDeliveryTarget,
  method: 'HEAD' | 'GET',
  signal: AbortSignal,
): Promise<{ status: number; headers: Headers }> {
  const pinnedAddress =
    validated.addresses.find((entry) => entry.family === 4) ?? validated.addresses[0];
  if (!pinnedAddress) {
    throw new Error('url_points_to_internal_network');
  }
  const requestImpl = validated.url.protocol === 'http:' ? http.request : https.request;
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    let settled = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (deadlineTimer !== undefined) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
      signal.removeEventListener('abort', onAbort);
    };
    const settleResolve = (value: { status: number; headers: Headers }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const settleReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const req = requestImpl(
      validated.url,
      {
        method,
        lookup: createPinnedLookup(pinnedAddress),
        headers: BROKEN_TARGET_PROBE_HEADERS,
        timeout: BROKEN_TARGET_PROBE_TIMEOUT_MS,
      },
      (res) => {
        const headers = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) {
            for (const entry of value) headers.append(key, entry);
          } else {
            headers.set(key, value);
          }
        }
        const status = res.statusCode ?? 0;
        // Destroy the response stream immediately — broken-target probing only
        // inspects status and diagnostic headers, so never keep downloading body bytes.
        res.destroy();
        settleResolve({ status, headers });
      },
    );
    const onAbort = () => {
      req.destroy(new Error('probe_aborted'));
    };
    deadlineTimer = setTimeout(() => {
      req.destroy(new Error('probe_timeout'));
    }, BROKEN_TARGET_PROBE_TIMEOUT_MS);
    signal.addEventListener('abort', onAbort, { once: true });
    req.on('timeout', () => {
      req.destroy(new Error('probe_timeout'));
    });
    req.on('error', settleReject);
    req.end();
  });
}

type FetchTraceResult = {
  status: number;
  finalUrl: string;
  redirectChain: BrokenTargetRedirectHop[];
  headers: BrokenTargetDiagnosticHeaders;
};

async function fetchWithSafeRedirects(
  initialUrl: string,
  method: 'HEAD' | 'GET',
  fetchFn: typeof fetch,
  lookup: LookupFn | undefined,
  traceState: {
    finalUrl: string | null;
    redirectChain: BrokenTargetRedirectHop[];
    headers: BrokenTargetDiagnosticHeaders;
  },
): Promise<FetchTraceResult> {
  const signal = AbortSignal.timeout(BROKEN_TARGET_PROBE_TIMEOUT_MS);
  const redirectChain: BrokenTargetRedirectHop[] = [];
  let currentUrl = initialUrl;
  traceState.finalUrl = currentUrl;
  traceState.redirectChain = redirectChain;
  traceState.headers = emptyDiagnosticHeaders();

  for (let hop = 0; hop <= MAX_BROKEN_TARGET_REDIRECTS; hop += 1) {
    const validated = await assertProbeHopAllowed(currentUrl, lookup);
    let status: number;
    let rawHeaders: Headers;
    if (fetchFn === fetch) {
      const pinned = await pinnedProbeRequest(validated, method, signal);
      status = pinned.status;
      rawHeaders = pinned.headers;
    } else {
      const res = await fetchFn(currentUrl, {
        method,
        redirect: 'manual',
        headers: BROKEN_TARGET_PROBE_HEADERS,
        signal,
      });
      status = res.status;
      rawHeaders = res.headers;
      await Promise.resolve(res.body?.cancel()).catch(() => undefined);
    }
    const headers = extractDiagnosticHeaders(rawHeaders);
    traceState.headers = headers;
    if (status >= 300 && status < 400) {
      const location = rawHeaders?.get?.('location')?.trim() ?? null;
      if (!location) {
        redirectChain.push({ url: currentUrl, statusCode: status, location: null });
        return { status, finalUrl: currentUrl, redirectChain, headers };
      }
      const nextUrl = new URL(location, currentUrl).toString();
      redirectChain.push({ url: currentUrl, statusCode: status, location: nextUrl });
      if (hop === MAX_BROKEN_TARGET_REDIRECTS) {
        throw new Error('redirect_limit_exceeded');
      }
      currentUrl = nextUrl;
      traceState.finalUrl = currentUrl;
      continue;
    }
    return { status, finalUrl: currentUrl, redirectChain, headers };
  }
  throw new Error('redirect_limit_exceeded');
}

type BrokenTargetProbeResult = {
  resolved: boolean;
  statusCode: number | null;
  diagnostic: BrokenTargetProbeDiagnostic;
};

function isWafOrRateLimitedResponse(
  status: number,
  headers: BrokenTargetDiagnosticHeaders,
): boolean {
  if (status === 429) return true;
  if (status === 403 && Boolean(headers.xWaf || headers.retryAfter)) return true;
  return false;
}

async function probeBrokenTargetUrl(
  url: string,
  fetchFn: typeof fetch,
  lookup?: LookupFn,
): Promise<BrokenTargetProbeResult> {
  const checkedAt = new Date().toISOString();
  let lastMethod: 'HEAD' | 'GET' = 'HEAD';
  const traceState: {
    finalUrl: string | null;
    redirectChain: BrokenTargetRedirectHop[];
    headers: BrokenTargetDiagnosticHeaders;
  } = {
    finalUrl: url,
    redirectChain: [],
    headers: emptyDiagnosticHeaders(),
  };
  try {
    const headTrace = await fetchWithSafeRedirects(url, 'HEAD', fetchFn, lookup, traceState);
    if (headTrace.status >= 200 && headTrace.status < 300) {
      return {
        resolved: true,
        statusCode: headTrace.status,
        diagnostic: {
          checkedAt,
          method: 'HEAD',
          statusCode: headTrace.status,
          finalUrl: headTrace.finalUrl,
          redirectChain: headTrace.redirectChain,
          headers: headTrace.headers,
          error: null,
        },
      };
    }
    // Avoid compounding upstream WAF blocks when HEAD is explicitly WAF/rate-limited.
    if (isWafOrRateLimitedResponse(headTrace.status, headTrace.headers)) {
      return {
        resolved: false,
        statusCode: headTrace.status,
        diagnostic: {
          checkedAt,
          method: 'HEAD',
          statusCode: headTrace.status,
          finalUrl: headTrace.finalUrl,
          redirectChain: headTrace.redirectChain,
          headers: headTrace.headers,
          error: null,
        },
      };
    }

    lastMethod = 'GET';
    const getTrace = await fetchWithSafeRedirects(url, 'GET', fetchFn, lookup, traceState);
    const resolved = getTrace.status >= 200 && getTrace.status < 300;
    return {
      resolved,
      statusCode: getTrace.status,
      diagnostic: {
        checkedAt,
        method: 'GET',
        statusCode: getTrace.status,
        finalUrl: getTrace.finalUrl,
        redirectChain: getTrace.redirectChain,
        headers: getTrace.headers,
        error: null,
      },
    };
  } catch (err) {
    return {
      resolved: false,
      statusCode: null,
      diagnostic: {
        checkedAt,
        method: lastMethod,
        statusCode: null,
        finalUrl: traceState.finalUrl,
        redirectChain: traceState.redirectChain,
        headers: traceState.headers,
        error: err instanceof Error ? err.message.slice(0, 200) : 'probe_failed',
      },
    };
  }
}

function probeHostKey(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return 'unknown';
  }
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Probes broken target URLs reported by DataForSEO against live HTTP origins so
 * recently fixed endpoints drop off immediately rather than waiting weeks for
 * backlink index recrawls. Consecutive probes to the same host are serialized
 * with gentle pacing to avoid triggering upstream WAF rate limits.
 */
export async function verifyBrokenTargetsLive<T extends BrokenTargetRow>(
  rows: readonly T[],
  domain: string,
  opts?: {
    fetchImpl?: typeof fetch;
    lookup?: LookupFn;
    hostDelayMs?: number;
    maxProbes?: number;
  },
): Promise<{
  activeRows: T[];
  resolvedRows: T[];
  diagnosticsByUrl: Record<string, BrokenTargetProbeDiagnostic>;
}> {
  const normalizedDomain = normalizeProbeDomain(domain);
  if (rows.length === 0 || isSkippableProbeDomain(normalizedDomain)) {
    return { activeRows: [...rows], resolvedRows: [], diagnosticsByUrl: {} };
  }

  const maxProbes = opts?.maxProbes ?? MAX_BROKEN_TARGET_PROBES;
  const probeUrls: string[] = [];
  const seenUrls = new Set<string>();
  for (const row of rows) {
    if (seenUrls.has(row.url)) continue;
    if (!isAllowedBrokenTargetUrl(row.url, normalizedDomain)) continue;
    seenUrls.add(row.url);
    probeUrls.push(row.url);
    if (probeUrls.length >= maxProbes) break;
  }

  if (probeUrls.length === 0) {
    return { activeRows: [...rows], resolvedRows: [], diagnosticsByUrl: {} };
  }

  const hostQueues: string[][] = [];
  const queueByHost = new Map<string, string[]>();
  for (const url of probeUrls) {
    const host = probeHostKey(url);
    let queue = queueByHost.get(host);
    if (!queue) {
      queue = [];
      queueByHost.set(host, queue);
      hostQueues.push(queue);
    }
    queue.push(url);
  }

  const fetchFn = opts?.fetchImpl ?? globalThis.fetch;
  const hostDelayMs = opts?.hostDelayMs ?? (opts?.fetchImpl ? 0 : BROKEN_TARGET_SAME_HOST_DELAY_MS);
  const outcomes = new Map<string, BrokenTargetProbeResult>();
  let hostCursor = 0;
  const workerCount = Math.min(BROKEN_TARGET_PROBE_CONCURRENCY, hostQueues.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (hostCursor < hostQueues.length) {
        const idx = hostCursor;
        hostCursor += 1;
        const urlsForHost = hostQueues[idx];
        if (!urlsForHost) continue;
        for (let i = 0; i < urlsForHost.length; i += 1) {
          const url = urlsForHost[i];
          if (!url) continue;
          outcomes.set(url, await probeBrokenTargetUrl(url, fetchFn, opts?.lookup));
          if (i + 1 < urlsForHost.length && hostDelayMs > 0) {
            await sleepMs(hostDelayMs);
          }
        }
      }
    }),
  );

  const diagnosticsByUrl: Record<string, BrokenTargetProbeDiagnostic> = {};
  for (const [url, outcome] of outcomes.entries()) {
    diagnosticsByUrl[url] = outcome.diagnostic;
  }

  const activeRows: T[] = [];
  const resolvedRows: T[] = [];
  for (const row of rows) {
    const outcome = outcomes.get(row.url);
    if (outcome?.resolved) {
      resolvedRows.push(row);
    } else if (outcome && outcome.statusCode !== null) {
      activeRows.push({ ...row, statusCode: outcome.statusCode });
    } else {
      activeRows.push(row);
    }
  }
  return { activeRows, resolvedRows, diagnosticsByUrl };
}

export async function inspectAuthorityReferringDomains(input: AuthorityListInput) {
  const limit = authorityLimit(input.limit);
  const { results, ...receipt } = await authorityRequest(
    'backlinks/referring_domains/live',
    { target: input.domain, limit, order_by: ['rank,desc'] },
    input,
  );
  return {
    ...receipt,
    rows: results
      .flatMap((result) => objects(result.items))
      .flatMap((item) => {
        const domain = compact(item.domain, 500);
        return domain
          ? [
              {
                domain,
                backlinks: authorityNumber(item.backlinks),
                rank: authorityNumber(item.rank),
                spamScore: authorityNumber(item.backlinks_spam_score ?? item.spam_score),
              },
            ]
          : [];
      }),
  };
}
