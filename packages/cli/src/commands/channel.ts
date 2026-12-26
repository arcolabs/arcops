import { resolveAuth, CliUsageError } from '../config';
import { apiGet } from '../api';
import { detectOutputFormat, printJson, printTable } from '../output';
import { resolveSiteOrExit } from '../lib/site-resolve';

type SiteArgs = {
  site?: string;
  token?: string;
  api?: string;
  workspace?: string;
  output?: string;
};

function requireSiteArg(site?: string): string {
  if (!site) throw new CliUsageError('site argument required (numeric id or domain)');
  return site;
}

export async function emailLs(args: SiteArgs) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(requireSiteArg(args.site), auth);
  const data = await apiGet<{
    channels: Record<string, unknown>[];
    effective_routing?: unknown;
  }>(`/api/sites/${site.id}/email/channels`, auth);
  if (detectOutputFormat(args.output) === 'json') return printJson(data);
  printTable(
    (data.channels ?? []).map((c) => ({
      direction: c.direction ?? '-',
      provider: c.provider ?? '-',
      status: c.status ?? '-',
      address: c.address ?? c.domain ?? '-',
      health: c.health_status ?? c.last_health_status ?? '-',
    })),
    ['direction', 'provider', 'status', 'address', 'health'],
  );
}

export async function telegramLs(args: SiteArgs) {
  const auth = resolveAuth(args);
  const site = await resolveSiteOrExit(requireSiteArg(args.site), auth);
  const data = await apiGet<{ bots: Record<string, unknown>[] }>(
    `/api/sites/${site.id}/telegram/bots`,
    auth,
  );
  if (detectOutputFormat(args.output) === 'json') return printJson(data);
  printTable(
    (data.bots ?? []).map((b) => ({
      id: b.id ?? '-',
      username: b.bot_username ?? '-',
      status: b.status ?? '-',
      ingest_mode: b.ingest_mode ?? '-',
      has_token: b.has_token ? 'yes' : 'no',
      last_error: b.last_error ?? '',
    })),
    ['id', 'username', 'status', 'ingest_mode', 'has_token', 'last_error'],
  );
}
