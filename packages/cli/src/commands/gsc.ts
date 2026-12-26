import { resolveAuth } from '../config';
import { apiGet } from '../api';
import { detectOutputFormat, printJson, printTable, info } from '../output';
import { resolveSiteOrExit } from '../lib/site-resolve';

const COLS = {
  query:   ['query', 'clicks', 'impressions', 'ctr', 'position'] as const,
  page:    ['page',  'clicks', 'impressions', 'ctr', 'position'] as const,
  country: ['country', 'clicks', 'impressions'] as const,
};

export async function query(args: { site?: string; days?: string; limit?: string; page?: string; token?: string; api?: string; workspace?: string; output?: string }) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const query: Record<string, string | number | undefined> = { dim: 'query' };
  if (args.days)  query.days  = Number(args.days);
  if (args.limit) query.limit = Number(args.limit);
  if (args.page)  query.page  = args.page;
  const data = await apiGet<{ rows: Record<string, unknown>[] }>(`/api/sites/${site.id}/gsc`, { api: auth.api, token: auth.token, query });
  const fmt = detectOutputFormat(args.output);
  if (fmt === 'json') return printJson(data.rows);
  printTable(data.rows, [...COLS.query]);
}

export async function page(args: { site?: string; days?: string; limit?: string; token?: string; api?: string; workspace?: string; output?: string }) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const query: Record<string, string | number | undefined> = { dim: 'page' };
  if (args.days)  query.days  = Number(args.days);
  if (args.limit) query.limit = Number(args.limit);
  const data = await apiGet<{ rows: Record<string, unknown>[] }>(`/api/sites/${site.id}/gsc`, { api: auth.api, token: auth.token, query });
  const fmt = detectOutputFormat(args.output);
  if (fmt === 'json') return printJson(data.rows);
  printTable(data.rows, [...COLS.page]);
}

export async function country(args: { site?: string; days?: string; limit?: string; token?: string; api?: string; workspace?: string; output?: string }) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const query: Record<string, string | number | undefined> = { dim: 'country' };
  if (args.days)  query.days  = Number(args.days);
  if (args.limit) query.limit = Number(args.limit);
  const data = await apiGet<{ rows: Record<string, unknown>[] }>(`/api/sites/${site.id}/gsc`, { api: auth.api, token: auth.token, query });
  const fmt = detectOutputFormat(args.output);
  if (fmt === 'json') return printJson(data.rows);
  printTable(data.rows, [...COLS.country]);
}

export async function anomalies(args: {
  site?: string;
  'drop-pct'?: string;
  'min-clicks'?: string;
  'min-impressions'?: string;
  'no-url-check'?: string;
  token?: string;
  api?: string;
  output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const query: Record<string, string | number | undefined> = {};
  if (args['drop-pct']) query.drop_pct = Number(args['drop-pct']);
  if (args['min-clicks']) query.min_clicks = Number(args['min-clicks']);
  if (args['min-impressions']) query.min_impressions = Number(args['min-impressions']);
  if (args['no-url-check'] === 'true') query.check_urls = 'false';

  const report = await apiGet<{
    domain: string;
    anchor_date: string | null;
    metrics: {
      recent_7d: { clicks: number; impressions: number };
      clicks_change_pct: number | null;
      impressions_change_pct: number | null;
    };
    urls_checked: Array<Record<string, unknown>>;
    anomalies: Array<{
      metric: string;
      severity: string;
      window: string;
      observed: string;
      url: string | null;
      detail: string;
    }>;
  }>(`/api/sites/${site.id}/gsc/anomalies`, {
    api: auth.api,
    token: auth.token,
    query,
  });

  const fmt = detectOutputFormat(args.output);
  if (fmt === 'json') return printJson(report);

  const clicksDelta =
    report.metrics.clicks_change_pct != null
      ? ` (${report.metrics.clicks_change_pct > 0 ? '+' : ''}${report.metrics.clicks_change_pct}%)`
      : '';
  const impDelta =
    report.metrics.impressions_change_pct != null
      ? ` (${report.metrics.impressions_change_pct > 0 ? '+' : ''}${report.metrics.impressions_change_pct}%)`
      : '';
  info(
    `GSC ${report.domain} (anchor ${report.anchor_date ?? 'n/a'}): 7d clicks=${report.metrics.recent_7d.clicks}${clicksDelta}  7d impressions=${report.metrics.recent_7d.impressions}${impDelta}  urls_checked=${report.urls_checked.length}  anomalies=${report.anomalies.length}`,
  );
  if (report.anomalies.length === 0) {
    info('No GSC anomalies detected.');
    return;
  }
  printTable(
    report.anomalies.map((a) => ({ ...a, url: a.url ?? 'site-wide' })),
    ['severity', 'metric', 'window', 'observed', 'url', 'detail'],
  );
}

export async function sitemaps(args: {
  site?: string;
  token?: string;
  api?: string;
  workspace?: string;
  output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const data = await apiGet<{
    status: string;
    rows: Array<{
      path: string;
      type: string;
      isPending: boolean;
      isSitemapsIndex: boolean;
      errors: number;
      warnings: number;
      submittedUrls: number;
      indexedUrls?: number;
      lastSubmitted: string | null;
      lastDownloaded: string | null;
    }>;
    totals: {
      sitemaps: number;
      pending: number;
      errors: number;
      warnings: number;
      submittedUrls: number;
      indexedUrls?: number;
    };
    checkedAt: string;
  }>(`/api/sites/${site.id}/gsc/sitemaps`, { api: auth.api, token: auth.token });

  const fmt = detectOutputFormat(args.output);
  if (fmt === 'json') return printJson(data);

  const totalIndexed = data.totals.indexedUrls != null ? String(data.totals.indexedUrls) : 'n/a';
  info(
    `GSC sitemaps ${site.domain} (${data.status}): sitemaps=${data.totals.sitemaps} submitted=${data.totals.submittedUrls} indexed=${totalIndexed} errors=${data.totals.errors} warnings=${data.totals.warnings}`,
  );
  if (data.rows.length === 0) {
    info('No GSC sitemaps reported.');
    return;
  }
  printTable(
    data.rows.map((r) => ({
      path: r.path,
      submitted: r.submittedUrls,
      indexed: r.indexedUrls != null ? r.indexedUrls : 'n/a',
      errors: r.errors,
      warnings: r.warnings,
      pending: r.isPending ? 'yes' : 'no',
      last_downloaded: r.lastDownloaded ?? '-',
    })),
    ['path', 'submitted', 'indexed', 'errors', 'warnings', 'pending', 'last_downloaded'],
  );
}

export async function indexHealth(args: {
  site?: string;
  token?: string;
  api?: string;
  workspace?: string;
  output?: string;
}) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(args.site ?? '', auth);
  const data = await apiGet<{
    status: string;
    site_id: number;
    sampled_date: string | null;
    sampled_count: number;
    indexed_count: number;
    indexed_ratio: number | null;
    discovered_not_indexed_count: number;
    discovered_not_indexed_ratio: number | null;
    crawled_not_indexed_count: number;
    coverage_breakdown: Array<{ state: string; count: number; pct: number }>;
    alerts: Array<{ code: string; severity: string; message: string }>;
    sitemap_snapshot_date: string | null;
    sitemap_snapshots: Array<Record<string, unknown>>;
    samples: Array<Record<string, unknown>>;
  }>(`/api/sites/${site.id}/gsc/index-health`, { api: auth.api, token: auth.token });

  const fmt = detectOutputFormat(args.output);
  if (fmt === 'json') return printJson(data);

  const indexedPct =
    data.indexed_ratio != null ? `${Math.round(data.indexed_ratio * 1000) / 10}%` : 'n/a';
  const discoveredPct =
    data.discovered_not_indexed_ratio != null
      ? `${Math.round(data.discovered_not_indexed_ratio * 1000) / 10}%`
      : 'n/a';
  info(
    `GSC index-health ${site.domain} (${data.sampled_date ?? 'no samples'}): sampled=${data.sampled_count} indexed=${data.indexed_count} (${indexedPct}) discovered_not_indexed=${data.discovered_not_indexed_count} (${discoveredPct}) alerts=${data.alerts.length}`,
  );
  if (data.alerts.length > 0) {
    for (const a of data.alerts) {
      info(`[${a.severity}] ${a.code}: ${a.message}`);
    }
  }
  if (data.coverage_breakdown.length > 0) {
    printTable(data.coverage_breakdown, ['state', 'count', 'pct']);
  } else {
    info('No GSC URL inspection samples recorded yet.');
  }
}
