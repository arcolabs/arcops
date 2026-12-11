import { apiGet, apiPost } from '../api';
import { resolveAuth } from '../config';
import { resolveSiteOrExit } from '../lib/site-resolve';
import {
  detectOutputFormat,
  error,
  info,
  printJson,
  printTable,
  type OutputFormat,
} from '../output';
import { formatUsageReceipt, type ToolUsageReceiptDto } from './authority';

export interface SeoAuditResponse {
  snapshot: {
    fetchedAt: string;
    rankedKeywordsTotal: number;
    referringDomains: number;
    backlinks: number;
    brokenBacklinks: number;
    domainRank: number | null;
    findings: Array<{
      id: string;
      severity: string;
      title: string;
      detail: string;
      metric?: string;
      recommendation: string;
      pageUrl?: string | null;
    }>;
  } | null;
}

export interface SeoKeywordsResponse {
  site: { id: number; name: string; domain: string };
  location_name: string;
  language_name: string;
  seeds: string[];
  rows: Array<{
    keyword: string;
    searchVolume?: number;
    search_volume?: number;
    cpcUsd?: number;
    cpc_usd?: number;
    competition?: number;
    intent?: string | null;
  }>;
  seed_coverage?: Array<{ keyword: string; status: string }>;
  usage: ToolUsageReceiptDto;
}

export interface SeoSerpResponse {
  site: { id: number; name: string; domain: string };
  location_name: string;
  language_name: string;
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
  usage: ToolUsageReceiptDto;
}

function outputFormat(flag?: string): OutputFormat {
  return detectOutputFormat(flag === 'table' ? 'text' : flag);
}

function parseCommaListFlag(raw: string | undefined, flagName: string): string[] {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed === 'true') {
    error(`${flagName} is required (comma-separated list)`);
    process.exit(2);
  }
  const items = trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length === 0) {
    error(`${flagName} must contain at least one non-empty item`);
    process.exit(2);
  }
  return items;
}

function optionalStringFlag(raw: string | undefined, flagName: string): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'true') {
    error(`${flagName} requires a non-empty value`);
    process.exit(2);
  }
  return trimmed;
}

export async function audit(args: {
  site?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const result = await apiGet<SeoAuditResponse>(`/api/sites/${site.id}/seo-audit`, {
    api: auth.api,
    token: auth.token,
  });

  if (outputFormat(args.output) === 'json') return printJson(result);

  const snap = result.snapshot;
  if (!snap) {
    info(`No SEO audit snapshot available for ${site.domain}.`);
    return;
  }

  info(
    `SEO audit for ${site.domain} (fetched ${snap.fetchedAt}): ranked_keywords=${snap.rankedKeywordsTotal}, ` +
      `referring_domains=${snap.referringDomains}, backlinks=${snap.backlinks}, broken=${snap.brokenBacklinks}, ` +
      `domain_rank=${snap.domainRank ?? '—'}, findings=${snap.findings.length}`,
  );
  if (snap.findings.length === 0) {
    info('No SEO audit findings.');
    return;
  }
  printTable(
    snap.findings.map((f) => ({
      severity: f.severity,
      title: f.title,
      metric: f.metric ?? '—',
      page_url: f.pageUrl ?? 'site-wide',
      recommendation: f.recommendation,
    })),
    ['severity', 'title', 'metric', 'page_url', 'recommendation'],
  );
}

export async function keywords(args: {
  site?: string;
  seeds?: string;
  country?: string;
  language?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  const seeds = parseCommaListFlag(args.seeds, '--seeds');
  const country = optionalStringFlag(args.country, '--country');
  const language = optionalStringFlag(args.language, '--language');

  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const body: Record<string, unknown> = { seeds };
  if (country !== undefined) body.country = country;
  if (language !== undefined) body.language = language;

  const result = await apiPost<SeoKeywordsResponse>(`/api/sites/${site.id}/tools/seo/keywords`, {
    api: auth.api,
    token: auth.token,
    body,
  });

  if (outputFormat(args.output) === 'json') return printJson(result);

  info(
    `Keyword demand for ${result.site.domain} (${result.location_name} / ${result.language_name}, ` +
      `rows=${result.rows.length}, ${formatUsageReceipt(result.usage)})`,
  );
  printTable(
    result.rows.map((r) => ({
      keyword: r.keyword,
      volume: r.searchVolume ?? r.search_volume ?? 0,
      cpc_usd: r.cpcUsd ?? r.cpc_usd ?? 0,
      competition: r.competition ?? 0,
      intent: r.intent ?? '—',
    })),
    ['keyword', 'volume', 'cpc_usd', 'competition', 'intent'],
  );
}

export async function serp(args: {
  site?: string;
  queries?: string;
  country?: string;
  language?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  const queries = parseCommaListFlag(args.queries, '--queries');
  const country = optionalStringFlag(args.country, '--country');
  const language = optionalStringFlag(args.language, '--language');

  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const body: Record<string, unknown> = { queries };
  if (country !== undefined) body.country = country;
  if (language !== undefined) body.language = language;

  const result = await apiPost<SeoSerpResponse>(`/api/sites/${site.id}/tools/seo/serp`, {
    api: auth.api,
    token: auth.token,
    body,
  });

  if (outputFormat(args.output) === 'json') return printJson(result);

  info(
    `SERP results for ${result.site.domain} (${result.location_name} / ${result.language_name}, ` +
      `queries=${result.results.length}, ${formatUsageReceipt(result.usage)})`,
  );
  const flatRows: Array<Record<string, unknown>> = [];
  for (const r of result.results) {
    if (!r.items || r.items.length === 0) {
      flatRows.push({
        query: r.keyword,
        rank: '—',
        domain: '—',
        title: '(no organic results)',
        url: '',
      });
      continue;
    }
    for (const item of r.items) {
      flatRows.push({
        query: r.keyword,
        rank: item.rank,
        domain: item.domain,
        title: item.title,
        url: item.url,
      });
    }
  }
  printTable(flatRows, ['query', 'rank', 'domain', 'title', 'url']);
}
