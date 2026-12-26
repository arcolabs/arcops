import { resolveAuth, CliUsageError } from '../config';
import { apiGet } from '../api';
import { detectOutputFormat, info, printJson, printTable } from '../output';
import { resolveSiteOrExit } from '../lib/site-resolve';

type CommonArgs = {
  site?: string;
  token?: string;
  api?: string;
  workspace?: string;
  output?: string;
};

type DataArgs = CommonArgs & {
  days?: string;
  from?: string;
  to?: string;
  refresh?: string;
};

function requireSiteArg(site?: string): string {
  if (!site) throw new CliUsageError('site argument required (numeric id or domain)');
  return site;
}

function buildDateQuery(args: DataArgs, includeRefresh = false): Record<string, string | number | undefined> {
  const query: Record<string, string | number | undefined> = {};
  if (args.from && args.to) {
    query.from = args.from;
    query.to = args.to;
  } else if (args.from || args.to) {
    throw new CliUsageError('Pass both --from and --to together (YYYY-MM-DD).');
  } else if (args.days !== undefined) {
    const days = Number(args.days);
    if (!Number.isInteger(days) || days <= 0) {
      throw new CliUsageError('--days must be a positive integer.');
    }
    query.days = days;
  }
  if (includeRefresh && args.refresh === 'true') {
    query.refresh = '1';
  }
  return query;
}

function renderDoctor(title: string, doc: Record<string, unknown>) {
  const health = (doc.health ?? {}) as Record<string, unknown>;
  info(`${title}: status=${String(doc.status ?? 'unknown')} health=${String(health.status ?? 'unknown')}`);
  if (health.checked_at) info(`checked_at: ${String(health.checked_at)}`);
  if (health.error) info(`error:      ${String(health.error)}`);
  printTable(
    [
      {
        provider: doc.provider ?? '',
        site_id: doc.site_id ?? '',
        status: doc.status ?? '',
        health: health.status ?? '',
        checked_at: health.checked_at ?? '-',
      },
    ],
    ['provider', 'site_id', 'status', 'health', 'checked_at'],
  );
}

// ── Bing Webmaster Tools ─────────────────────────────────────────────────

export async function bingData(args: DataArgs) {
  const auth = resolveAuth(args);
  const siteArg = requireSiteArg(args.site);
  const query = buildDateQuery(args);
  const site = await resolveSiteOrExit(siteArg, auth);
  const data = await apiGet<Record<string, unknown>>(`/api/sites/${site.id}/bing/data`, {
    api: auth.api,
    token: auth.token,
    query,
  });
  if (detectOutputFormat(args.output) === 'json') return printJson(data);
  const queries = Array.isArray(data.queries) ? (data.queries as Record<string, unknown>[]) : [];
  info(`Bing data for ${site.domain} (queries=${queries.length})`);
  if (queries.length > 0) {
    printTable(queries.slice(0, 20), Object.keys(queries[0]).slice(0, 6));
  } else {
    printJson(data);
  }
}

export async function bingDoctor(args: CommonArgs) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(requireSiteArg(args.site), auth);
  const doc = await apiGet<Record<string, unknown>>(`/api/sites/${site.id}/bing/doctor`, {
    api: auth.api,
    token: auth.token,
  });
  if (detectOutputFormat(args.output) === 'json') return printJson(doc);
  renderDoctor(`Bing doctor (${site.domain})`, doc);
}

export async function bingQuota(args: CommonArgs) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(requireSiteArg(args.site), auth);
  const quota = await apiGet<{
    dailyQuota: number | null;
    monthlyQuota: number | null;
    checkedAt: string;
  }>(`/api/sites/${site.id}/bing/quota`, {
    api: auth.api,
    token: auth.token,
  });
  if (detectOutputFormat(args.output) === 'json') return printJson(quota);
  printTable(
    [
      {
        site: site.domain,
        daily_quota: quota.dailyQuota ?? 'n/a',
        monthly_quota: quota.monthlyQuota ?? 'n/a',
        checked_at: quota.checkedAt,
      },
    ],
    ['site', 'daily_quota', 'monthly_quota', 'checked_at'],
  );
}

// ── IndexNow ─────────────────────────────────────────────────────────────

export async function indexnowDoctor(args: CommonArgs) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(requireSiteArg(args.site), auth);
  const doc = await apiGet<Record<string, unknown>>(`/api/sites/${site.id}/indexnow/doctor`, {
    api: auth.api,
    token: auth.token,
  });
  if (detectOutputFormat(args.output) === 'json') return printJson(doc);
  renderDoctor(`IndexNow doctor (${site.domain})`, doc);
}

// ── Yandex Webmaster ─────────────────────────────────────────────────────

export async function yandexData(args: DataArgs) {
  const auth = resolveAuth(args);
  const siteArg = requireSiteArg(args.site);
  const query = buildDateQuery(args, true);
  const site = await resolveSiteOrExit(siteArg, auth);
  const data = await apiGet<Record<string, unknown>>(`/api/sites/${site.id}/yandex/data`, {
    api: auth.api,
    token: auth.token,
    query,
  });
  if (detectOutputFormat(args.output) === 'json') return printJson(data);
  const queries = Array.isArray(data.queries) ? (data.queries as Record<string, unknown>[]) : [];
  info(`Yandex data for ${site.domain} (queries=${queries.length})`);
  if (queries.length > 0) {
    printTable(queries.slice(0, 20), Object.keys(queries[0]).slice(0, 6));
  } else {
    printJson(data);
  }
}

export async function yandexDoctor(args: CommonArgs) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(requireSiteArg(args.site), auth);
  const doc = await apiGet<Record<string, unknown>>(`/api/sites/${site.id}/yandex/doctor`, {
    api: auth.api,
    token: auth.token,
  });
  if (detectOutputFormat(args.output) === 'json') return printJson(doc);
  renderDoctor(`Yandex doctor (${site.domain})`, doc);
}

export async function yandexQuota(args: CommonArgs) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(requireSiteArg(args.site), auth);
  const quota = await apiGet<Record<string, unknown>>(`/api/sites/${site.id}/yandex/quota`, {
    api: auth.api,
    token: auth.token,
  });
  if (detectOutputFormat(args.output) === 'json') return printJson(quota);
  printTable(
    [
      {
        site: site.domain,
        daily_quota: quota.daily_quota ?? quota.dailyQuota ?? 'n/a',
        quota_remainder: quota.quota_remainder ?? quota.quotaRemainder ?? 'n/a',
        checked_at: quota.checkedAt ?? quota.checked_at ?? '-',
      },
    ],
    ['site', 'daily_quota', 'quota_remainder', 'checked_at'],
  );
}
