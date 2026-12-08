import { resolveAuth } from '../config';
import { apiGet } from '../api';
import { detectOutputFormat, printJson, printTable, info } from '../output';
import { resolveSiteOrExit } from '../lib/site-resolve';

const COLS = {
  query:   ['query', 'clicks', 'impressions', 'ctr', 'position'] as const,
  page:    ['page',  'clicks', 'impressions', 'ctr', 'position'] as const,
  country: ['country', 'clicks', 'impressions'] as const,
};

export async function query(args: { site?: string; days?: string; limit?: string; page?: string; token?: string; api?: string; output?: string }) {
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

export async function page(args: { site?: string; days?: string; limit?: string; token?: string; api?: string; output?: string }) {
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

export async function country(args: { site?: string; days?: string; limit?: string; token?: string; api?: string; output?: string }) {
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
