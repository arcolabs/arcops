import { apiGet, apiPost } from '../api';
import { resolveAuth } from '../config';
import { resolveSiteOrExit } from '../lib/site-resolve';
import {
  detectOutputFormat,
  formatUsdCents,
  info,
  printJson,
  printKV,
  printTable,
  type OutputFormat,
} from '../output';

export interface AuthorityBrokenTargetDto {
  url: string;
  sourceUrl: string;
  sourceDomain: string | null;
  statusCode: number | null;
}

export interface AuthoritySnapshotDto {
  weekStart: string;
  referringDomains: number;
  referringMainDomains: number | null;
  dofollowReferringDomains: number | null;
  newReferringDomains: number;
  lostReferringDomains: number;
  backlinks: number;
  brokenBacklinks: number;
  domainRating: number | null;
  ahrefsRank: number | null;
  rank: number | null;
  spamScore: number;
  topTargets?: Array<{ url: string; referringDomains: number }>;
  brokenTargets?: AuthorityBrokenTargetDto[];
  topReferringDomains?: Array<{ domain: string; backlinks: number | null; rank: number | null }>;
  fetchedAt: string;
}

export interface ToolUsageReceiptDto {
  usage_uid: string;
  billing_mode: 'byok' | 'complimentary' | 'included_quota' | 'credit_charged' | 'cache_hit';
  cache_hit: boolean;
  raw_cost_micros: number;
  billed_cents: number;
}

export interface AuthorityToolResponse {
  site: { id: number; name: string; domain: string };
  cached?: boolean;
  snapshot: AuthoritySnapshotDto | null;
  usage: ToolUsageReceiptDto | null;
}

function outputFormat(flag?: string): OutputFormat {
  return detectOutputFormat(flag === 'table' ? 'text' : flag);
}

export function formatUsageReceipt(usage: ToolUsageReceiptDto | null | undefined): string {
  if (!usage) return '';
  const costPart = usage.cache_hit ? 'cache hit ($0.00)' : formatUsdCents(usage.billed_cents);
  return `${usage.billing_mode}, ${costPart}, uid=${usage.usage_uid}`;
}

export async function snapshot(args: {
  site?: string;
  refresh?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const refresh = args.refresh === 'true';

  const result = refresh
    ? await apiPost<AuthorityToolResponse>(`/api/sites/${site.id}/tools/authority/refresh`, {
        api: auth.api,
        token: auth.token,
        body: {},
      })
    : await apiGet<AuthorityToolResponse>(`/api/sites/${site.id}/tools/authority`, {
        api: auth.api,
        token: auth.token,
      });

  if (outputFormat(args.output) === 'json') return printJson(result);

  const snap = result.snapshot;
  if (!snap) {
    info(`No authority snapshot available for ${result.site.domain}. Pass --refresh to fetch one.`);
    return;
  }

  const kvRows: [string, string][] = [
    ['site', `${result.site.domain} (#${result.site.id})`],
    ['week_start', snap.weekStart],
    ['referring_domains', String(snap.referringDomains)],
    ['dofollow_referring_domains', snap.dofollowReferringDomains != null ? String(snap.dofollowReferringDomains) : '—'],
    ['backlinks', String(snap.backlinks)],
    ['broken_backlinks', String(snap.brokenBacklinks)],
    ['domain_rating', snap.domainRating != null ? String(snap.domainRating) : '—'],
    ['ahrefs_rank', snap.ahrefsRank != null ? String(snap.ahrefsRank) : '—'],
    ['rank', snap.rank != null ? String(snap.rank) : '—'],
    ['spam_score', String(snap.spamScore)],
    ['fetched_at', snap.fetchedAt],
  ];
  if (result.usage) {
    kvRows.push(['usage', formatUsageReceipt(result.usage)]);
  }
  printKV(kvRows);

  const topDomains = snap.topReferringDomains ?? [];
  if (topDomains.length > 0) {
    info(`\nTop referring domains (${topDomains.length}):`);
    printTable(
      topDomains.map((d) => ({
        domain: d.domain,
        backlinks: d.backlinks ?? '—',
        rank: d.rank ?? '—',
      })),
      ['domain', 'backlinks', 'rank'],
    );
  }
}

export async function broken(args: {
  site?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const result = await apiGet<AuthorityToolResponse>(`/api/sites/${site.id}/tools/authority`, {
    api: auth.api,
    token: auth.token,
  });

  const brokenTargets = result.snapshot?.brokenTargets ?? [];
  if (outputFormat(args.output) === 'json') {
    return printJson({
      site: result.site,
      week_start: result.snapshot?.weekStart ?? null,
      fetched_at: result.snapshot?.fetchedAt ?? null,
      broken_targets: brokenTargets,
    });
  }

  info(
    `Verified broken backlink targets for ${result.site.domain}: ${brokenTargets.length}` +
      (result.snapshot ? ` (snapshot ${result.snapshot.weekStart})` : ''),
  );
  printTable(
    brokenTargets.map((t) => ({
      url: t.url,
      status_code: t.statusCode ?? '—',
      source_domain: t.sourceDomain ?? '—',
      source_url: t.sourceUrl,
    })),
    ['url', 'status_code', 'source_domain', 'source_url'],
  );
}
